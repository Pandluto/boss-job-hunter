#!/usr/bin/env node
/**
 * 跨专业通用版全套离线自测（8 大套件）：
 *   1) 未配置画像拦截 + 7 套行业模板完整性
 *   2) 金融硕士（仅正式 + 动态城市优先级 北京>深圳>上海 + 硕士放行/博士拦截 + 自定义排除词）
 *   3) 机械本科（仅实习 + 本科拦截硕士 + 自定义排除词「夜班」）
 *   4) 3年经验社招（关闭届别冲突 + 3-5年放行 + 可选允许猎头）
 *   5) 自定义 7:3 混投 + 每日随机上限 40~60 + 缺货回退保护
 *   6) 跨页 allowedJobKeys 隔离 + reserveAttempt + uncertain 锁与连续 3 笔熔断
 *   7) 45+ 城市搜索链接生成器 + review-batch.mjs 动态画像风险提示与研判单回归
 *   8) AI 判单二次确定性兜底 + 原文引文核验 + 招呼语防幻觉 + 峰谷成本账本 + 全仓隐私/本机路径泄漏扫描
 *   9) v1.2.0 新增：同公司累计上限 maxPerCompany=2、严格黑名单开关、模板占位符不误标已配置、agy_cli mock 模式
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { riskHints, runReviewBatch } from "./review-batch.mjs";
import { sanitizeSalaryDisplay } from "./boss-guard.mjs";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const { BossHunterDB, todayLocalDate } = require(path.join(ROOT, "lib/db.js"));
const { listProfileTemplates, getProfileTemplate } = require(path.join(ROOT, "lib/templates.js"));
const { buildBossSearchUrl } = require(path.join(ROOT, "lib/boss-codes.js"));
const { judgeJobsBatch } = require(path.join(ROOT, "lib/deepseek.js"));
const {
  scrubPii,
  hasCohortConflict,
  evaluateBossActivity,
  validateCustomGreeting,
  buildDeepSeekSystemPrompt,
  parseJudgeResponse,
  estimateDeepSeekCostRmb
} = require(path.join(ROOT, "lib/rules.js"));

function assert(cond, message) {
  if (!cond) throw new Error(`ASSERT FAILED: ${message}`);
}
function removeDb(p) {
  for (const f of [p, `${p}-wal`, `${p}-shm`]) {
    try { fs.rmSync(f, { force: true }); } catch { /* ignore */ }
  }
}

// ---------- 1. 未配置画像拦截 + 7 套模板加载 ----------
const templates = listProfileTemplates();
assert(templates.length === 7, `应包含 7 套跨专业模板，实际 ${templates.length}`);
for (const id of ["blank-template", "tech-ai-swe", "finance-accounting", "marketing-ops-pm", "design-media", "engineering-hardware", "experienced-general"]) {
  assert(Boolean(getProfileTemplate(id)), `缺少模板 ${id}`);
}
let threwUnconfigured = false;
try {
  await judgeJobsBatch([{ job_key: "boss:1", title: "测试", company: "测试" }], { profile: { profileConfigured: false } });
} catch (err) {
  threwUnconfigured = String(err.message).includes("尚未配置求职画像");
}
assert(threwUnconfigured, "未配置求职画像时应拒绝直接调用判单");
console.log("PASS [1/8] unconfigured profile guard & all 7 industry templates loaded");

// ---------- 2. 金融硕士（仅正式 + 动态城市优先级 北京>深圳>上海 + 学历放行/拦截） ----------
const dbPathFin = path.join(os.tmpdir(), `boss-pub-fin-${process.pid}.sqlite`);
removeDb(dbPathFin);
let db = new BossHunterDB(dbPathFin);
try {
  const finTpl = getProfileTemplate("finance-accounting");
  db.setConfig({
    ...finTpl.profile,
    profileConfigured: true,
    candidateEducation: "硕士",
    candidateCohort: "27",
    citiesPriority: ["北京", "深圳", "上海"],
    candidateSummary: "2027届金融学硕士，已通过CPA会计与财管，有券商行研与外企FP&A实习经验，熟练Excel与Python财务建模。"
  });
  const ing = db.ingestPage([
    { title: "财务分析（硕士及以上）", company: "某外企集团", city: "上海", salary_text: "15-22K", education_tag: "硕士", experience_tag: "在校/应届", job_url: "https://www.zhipin.com/job_detail/fin_sh.html" },
    { title: "经营分析专员", company: "某头部消费品", city: "北京", salary_text: "14-20K", education_tag: "硕士", experience_tag: "经验不限", job_url: "https://www.zhipin.com/job_detail/fin_bj.html" },
    { title: "金融量化研究员（仅限博士）", company: "某私募", city: "北京", salary_text: "30-50K", education_tag: "博士", experience_tag: "经验不限", job_url: "https://www.zhipin.com/job_detail/fin_phd.html" },
    { title: "财务实习生", company: "某事务所", city: "北京", salary_text: "150-200元/天", education_tag: "本科", experience_tag: "4天/周", job_url: "https://www.zhipin.com/job_detail/fin_int.html" },
    { title: "理财顾问（保险代理人）", company: "某保险", city: "北京", salary_text: "10-20K", education_tag: "本科", experience_tag: "经验不限", job_url: "https://www.zhipin.com/job_detail/fin_rej.html" }
  ]);
  assert(ing.insertedCount === 2, `金融硕士正式模式应放行 2 条（硕士上海+硕士北京），实际 ${ing.insertedCount}`);
  assert(ing.preFilteredCount === 3, `应拦截博士+实习+保险代理人共 3 条，实际 ${ing.preFilteredCount}`);

  // 两岗同分时，按用户配置的 北京 > 深圳 > 上海 排序，北京必须排在上海前面！
  db.db.prepare("UPDATE jobs SET status = 'shortlisted', llm_score = 88 WHERE status = 'new'").run();
  const firstPick = db.nextCandidate();
  assert(firstPick.candidate?.job_key === "boss:fin_bj", `动态城市优先级应先选北京，实际 ${firstPick.candidate?.job_key}`);
  console.log("PASS [2/8] finance master (formal_only + dynamic city priority 北京>上海 + master ok / phd blocked)");
} finally {
  db.close();
  removeDb(dbPathFin);
}

// ---------- 3. 机械本科（仅实习 + 本科拦截硕士 + 自定义雷区词「夜班」） ----------
const dbPathMech = path.join(os.tmpdir(), `boss-pub-mech-${process.pid}.sqlite`);
removeDb(dbPathMech);
db = new BossHunterDB(dbPathMech);
try {
  db.setConfig({
    ...getProfileTemplate("engineering-hardware").profile,
    profileConfigured: true,
    candidateEducation: "本科",
    candidateCohort: "28",
    jobMode: "intern_only",
    customJdRejectKeywords: ["夜班", "倒班", "普工"],
    candidateSummary: "2028届机械工程本科，熟练 SolidWorks/CAD 与单片机控制，参加过智能车竞赛。"
  });
  const ing = db.ingestPage([
    { title: "机械结构实习生（28届）", company: "苏州机器人", city: "苏州", salary_text: "180-220元/天", education_tag: "本科", experience_tag: "4天/周", job_url: "https://www.zhipin.com/job_detail/m_ok.html" },
    { title: "结构工程师（正式全职）", company: "苏州制造", city: "苏州", salary_text: "10-15K", education_tag: "本科", experience_tag: "经验不限", job_url: "https://www.zhipin.com/job_detail/m_formal.html" },
    { title: "机电实习生（仅限硕士）", company: "某研究所", city: "苏州", salary_text: "200-250元/天", education_tag: "硕士", experience_tag: "4天/周", job_url: "https://www.zhipin.com/job_detail/m_ms.html" },
    { title: "产线测试实习生", company: "某工厂", city: "苏州", salary_text: "200-220元/天", education_tag: "本科", jd_text: "需配合产线夜班轮岗", job_url: "https://www.zhipin.com/job_detail/m_night.html" }
  ]);
  assert(ing.insertedCount === 1 && ing.inserted[0].job_key === "boss:m_ok", `仅实习+本科+排除夜班应仅放行 m_ok，实际 ${JSON.stringify(ing.inserted)}`);
  console.log("PASS [3/8] mechanical bachelor (intern_only + cohort 28 + bachelor blocks master + custom reject 夜班)");
} finally {
  db.close();
  removeDb(dbPathMech);
}

// ---------- 4. 3 年经验社招（不限届别 + 放行 3-5 年 + 允许猎头开关） ----------
const dbPathExp = path.join(os.tmpdir(), `boss-pub-exp-${process.pid}.sqlite`);
removeDb(dbPathExp);
db = new BossHunterDB(dbPathExp);
try {
  db.setConfig({
    ...getProfileTemplate("experienced-general").profile,
    profileConfigured: true,
    candidateStatus: "experienced",
    candidateEducation: "本科",
    candidateYearsExp: 3,
    maxRequiredYearsExp: 5,
    allowProxy: true,
    fulltimeSalaryMinK: 15,
    fulltimeLowerBoundHardMaxK: 0,
    candidateSummary: "3年B端SaaS产品经理经验，主导过商业化计费与CRM中台上线，熟悉数据分析与SQL。"
  });
  const ing = db.ingestPage([
    { title: "高级SaaS产品经理", company: "某猎头代招", city: "杭州", salary_text: "25-40K", education_tag: "本科", experience_tag: "3-5年", is_proxy: true, job_url: "https://www.zhipin.com/job_detail/exp_ok.html" },
    { title: "产品总监", company: "某科技", city: "杭州", salary_text: "40-60K", education_tag: "本科", experience_tag: "10年以上", job_url: "https://www.zhipin.com/job_detail/exp_too_high.html" },
    { title: "初级产品助理", company: "某小厂", city: "杭州", salary_text: "6-8K", education_tag: "本科", experience_tag: "1-3年", job_url: "https://www.zhipin.com/job_detail/exp_low_sal.html" }
  ]);
  assert(ing.insertedCount === 1 && ing.inserted[0].job_key === "boss:exp_ok", `社招3年+allowProxy应放行 exp_ok，实际 ${JSON.stringify(ing.inserted)}`);
  console.log("PASS [4/8] experienced 3-year profile (3-5y allowed + allowProxy=true + 10y+ & low-salary blocked)");
} finally {
  db.close();
  removeDb(dbPathExp);
}

// ---------- 5. 自定义 7:3 混投 + 每日随机上限 40~60 ----------
const dbPathMix = path.join(os.tmpdir(), `boss-pub-mix-${process.pid}.sqlite`);
removeDb(dbPathMix);
db = new BossHunterDB(dbPathMix);
try {
  db.setConfig({
    profileConfigured: true,
    candidateSummary: "通用测试候选人简历摘要，具备多行业项目实践经验。",
    tracks: ["通用岗位"],
    jobMode: "mix",
    formalRatio: 7,
    internRatio: 3,
    dailyCapMin: 40,
    dailyCapMax: 60
  });
  const caps = [];
  for (let day = 1; day <= 20; day += 1) {
    const d = `2027-04-${String(day).padStart(2, "0")}`;
    const c1 = db.getDailyCapInfo(d);
    const c2 = db.getDailyCapInfo(d);
    assert(c1.cap >= 40 && c1.cap <= 60 && c1.cap === c2.cap, "每日随机上限应在 40~60 且当日固定");
    caps.push(c1.cap);
  }
  assert(new Set(caps).size > 1, "跨天随机上限应变化");

  const jobs = [];
  for (let i = 0; i < 45; i += 1) {
    jobs.push({ title: `正式岗${i}`, company: `公司F${i}`, city: "成都", salary_text: "10-18K", job_url: `https://www.zhipin.com/job_detail/mixf${i}.html` });
    jobs.push({ title: `实习生${i}`, company: `公司I${i}`, city: "成都", salary_text: "180-220元/天", job_url: `https://www.zhipin.com/job_detail/mixi${i}.html` });
  }
  db.ingestPage(jobs);
  db.db.prepare("UPDATE jobs SET status = 'shortlisted', llm_score = 85 WHERE status = 'new'").run();
  const cap = db.getMixStatus(todayLocalDate()).dailyCap;
  const seq = [];
  let last = null;
  for (let g = 0; g < 80; g += 1) {
    const pick = db.nextCandidate();
    if (!pick.canContinue) { last = pick; break; }
    seq.push(pick.appliedType === "formal" ? "F" : "I");
    db.recordResult({ job_key: pick.candidate.job_key, status: "applied" });
  }
  const expected = Array.from({ length: cap }, (_, i) => (i % 10 < 7 ? "F" : "I")).join("");
  assert(seq.join("") === expected && last?.stopReason === "DAILY_CAP_REACHED", "7:3 混投节奏或上限失败");
  console.log(`PASS [5/8] custom 7:3 mix & daily random cap (cap=${cap}, unique=${new Set(caps).size}/20)`);
} finally {
  db.close();
  removeDb(dbPathMix);
}

// ---------- 6. 跨页隔离 + reserveAttempt + uncertain 熔断 ----------
const dbPathIso = path.join(os.tmpdir(), `boss-pub-iso-${process.pid}.sqlite`);
removeDb(dbPathIso);
db = new BossHunterDB(dbPathIso);
try {
  db.setConfig({ profileConfigured: true, candidateSummary: "测试摘要内容用于隔离验证。", tracks: ["运营"], jobMode: "formal_only" });
  db.ingestPage([
    { title: "品牌策划", company: "旧页A", city: "杭州", salary_text: "10-15K", job_url: "https://www.zhipin.com/job_detail/iso_old.html" },
    { title: "内容运营", company: "新页B", city: "杭州", salary_text: "10-15K", job_url: "https://www.zhipin.com/job_detail/iso_b.html" },
    { title: "活动策划", company: "新页C", city: "杭州", salary_text: "10-15K", job_url: "https://www.zhipin.com/job_detail/iso_c.html" }
  ]);
  db.db.prepare("UPDATE jobs SET status = 'shortlisted', llm_score = CASE WHEN job_key='boss:iso_old' THEN 99 ELSE 85 END").run();
  const scoped = db.nextCandidate({ allowedJobKeys: ["boss:iso_b", "boss:iso_c"] });
  assert(scoped.candidate?.job_key === "boss:iso_b", "allowedJobKeys 应屏蔽旧页高分项");

  for (const key of ["boss:iso_b", "boss:iso_c", "boss:iso_old"]) {
    assert(db.reserveAttempt(key).reserved, `预占 ${key} 应成功`);
    db.recordResult({ job_key: key, status: "uncertain", reason: "未收到回执" });
  }
  const brk = db.nextCandidate();
  assert(!brk.canContinue && brk.stopReason === "UNCERTAIN_STREAK_BREAKER", "连续 3 笔 uncertain 应触发熔断");
  console.log("PASS [6/8] allowedJobKeys isolation + reserveAttempt + uncertain_streak>=3 breaker");
} finally {
  db.close();
  removeDb(dbPathIso);
}

// ---------- 7. URL 生成器 + review-batch.mjs 通用研判单 ----------
const builtUrl = buildBossSearchUrl({ city: "成都", query: "财务分析", experience: "在校/应届", salary: "10-20K", degree: "硕士" });
assert(builtUrl.includes("city=101270100") && builtUrl.includes("experience=108") && builtUrl.includes("salary=405") && builtUrl.includes("degree=204"), `URL 生成异常: ${builtUrl}`);
assert(sanitizeSalaryDisplay("\uE032\uE035K", "10-20K") === "10-20K（筛选栏/原字加密）", "加密薪资回退异常");

const dbPathRev = path.join(os.tmpdir(), `boss-pub-rev-${process.pid}.sqlite`);
const flowDir = path.join(os.tmpdir(), `boss-pub-flow-${process.pid}`);
removeDb(dbPathRev);
fs.rmSync(flowDir, { recursive: true, force: true });
fs.mkdirSync(flowDir, { recursive: true });
db = new BossHunterDB(dbPathRev);
try {
  const designProfile = {
    profileConfigured: true,
    profileName: "设计专业画像",
    candidateEducation: "本科",
    candidateCohort: "27",
    jobMode: "formal_only",
    customRiskKeywords: ["无偿试稿"],
    candidateSummary: "2027届视觉传达本科，熟练 Figma/PS/AE，有独立品牌视觉与交互作品集。",
    tracks: ["UI设计"]
  };
  db.setConfig(designProfile);
  db.ingestPage([{ title: "UI设计师", company: "某创意工坊", city: "杭州", salary_text: "10-15K", job_url: "https://www.zhipin.com/job_detail/rev_des.html", jd_text: "负责App界面视觉设计，需要无偿试稿且接受大小周。" }]);
  db.saveJudgeResults([{ job_key: "boss:rev_des", decision: "pass", score: 86, track: "UI设计", reason: "匹配", jd_quote: "负责App界面视觉设计", resume_quote: "熟练 Figma/PS/AE", quote_verified: true }], "deepseek_api:deepseek-flash");
  db.close();
  db = null;

  fs.writeFileSync(path.join(flowDir, "page.json"), JSON.stringify({
    url: builtUrl,
    filterReceipt: { city: "杭州", query: "UI设计", salaryFilter: "10-20K" },
    cards: [{ page_index: 0, job_url: "https://www.zhipin.com/job_detail/rev_des.html", external_job_id: "rev_des", company: "某创意工坊", title: "UI设计师" }]
  }));
  fs.writeFileSync(path.join(flowDir, "details.json"), JSON.stringify([
    { job_key: "boss:rev_des", external_job_id: "rev_des", matched: true, salary: "10-20K（筛选栏）", chatText: "立即沟通", bossActive: "今日活跃", text: "负责App界面视觉设计，需要无偿试稿且接受大小周。" }
  ]));

  runReviewBatch({ mode: "prepare", flowDir, dbPath: dbPathRev });
  const sh = runReviewBatch({ mode: "sheet", flowDir, dbPath: dbPathRev });
  const md = fs.readFileSync(sh.sheetPath, "utf8");
  assert(md.includes("自定义提示(无偿试稿)") && md.includes("出勤/排班提示") && md.includes("已逐字核验"), "研判单应按用户画像高亮自定义风险提示与引用核验");
  const hints = riskHints("高级财务", "某公司", "欢迎27/28届，接受硕士", "今日活跃", { candidateEducation: "硕士", candidateCohort: "27" });
  assert(!hints.some((h) => h.includes("学历") || h.includes("届别")), `硕士+27届不应误报学历或届别冲突: ${JSON.stringify(hints)}`);
  console.log("PASS [7/8] 45+ city URL builder & profile-driven review-batch sheet");
} finally {
  if (db) db.close();
  removeDb(dbPathRev);
  fs.rmSync(flowDir, { recursive: true, force: true });
}

// ---------- 8. P2 确定性防线 + 费率 + 全仓零个人隐私/写死路径扫描 ----------
assert(scrubPii("手机13900139000 邮箱a@b.com").includes("[手机号已隐藏]"), "PII 脱敏失败");
assert(hasCohortConflict("27/28届管培生", "欢迎2027届、2028届", "27").conflict === false, "27/28届不应误杀");
assert(hasCohortConflict("管培生", "仅招2028届，暂不考虑27届", "27").conflict === true, "暂不考虑27届应判冲突");
assert(evaluateBossActivity("本周活跃", "month").ok === true && evaluateBossActivity("半年前活跃", "month").ok === false, "活跃度判断错误");

const customProfile = {
  profileConfigured: true,
  candidateEducation: "本科",
  candidateCohort: "27",
  candidateSummary: "2027届法学本科，通过法律职业资格考试，有律所公司法务实习经验。",
  tracks: ["企业法务", "合规专员"],
  customJdMustHave: ["接受法学应届生"],
  customJdRejectKeywords: ["催收", "电销"]
};
const prompt = buildDeepSeekSystemPrompt(customProfile);
assert(prompt.includes("法学本科") && prompt.includes("接受法学应届生") && prompt.includes("催收"), "System prompt 应完全由用户画像驱动");

const parsed = parseJudgeResponse(JSON.stringify({
  results: [
    { job_key: "boss:law1", decision: "pass", score: 90, track: "企业法务", reason: "非常契合", jd_quote: "负责合同审核与企业合规", resume_quote: "通过法律职业资格考试", custom_greeting: "您好，我是2027届法学本科，已通过法考并有律所法务实习经历，期待交流。" },
    { job_key: "boss:law2", decision: "pass", score: 85, track: "法务", reason: "模型漏拦催收", jd_quote: "负责逾期电话催收", resume_quote: "法学本科" }
  ]
}), [
  { job_key: "boss:law1", title: "法务专员", company: "某科技", jd_text: "负责合同审核与企业合规工作，接受法学应届生。" },
  { job_key: "boss:law2", title: "法务催收专员", company: "某机构", jd_text: "负责逾期电话催收与账款提醒。" }
], customProfile);
assert(parsed[0].decision === "pass" && parsed[0].quote_verified === true && parsed[0].greeting_warning === "", "真实引文与法学招呼语应通过");
assert(parsed[1].decision === "skip" && parsed[1].reason.includes("催收"), "自定义雷区词二次兜底应拦截 LLM 误放行");

const gBad = validateCustomGreeting("我有8年大厂经验，加微信13800001111随时入职。", customProfile.candidateSummary, customProfile);
assert(gBad.includes("敏感联系方式") && gBad.includes("未确认"), "防幻觉招呼语校验失败");

const costDay = estimateDeepSeekCostRmb("deepseek-flash", { prompt_tokens: 10000, completion_tokens: 1000 }, new Date("2026-12-18T15:00:00+08:00"));
const costNight = estimateDeepSeekCostRmb("deepseek-flash", { prompt_tokens: 10000, completion_tokens: 1000 }, new Date("2026-12-18T02:00:00+08:00"));
assert(costDay.isPeak && !costNight.isPeak && costNight.costRmb < costDay.costRmb, "峰谷费率计算错误");

// 全仓隐私与本机路径泄漏扫描（仅检查通用敏感模式，不在测试代码中硬编码任何真实个人信息）
const forbiddenPatterns = [
  /[A-Za-z]:\\Users\\[^\s"'`]+/i,
  /[A-Za-z]:[\\/]Mywork/i,
  /\bsk-[a-zA-Z0-9]{20,}\b/
];
function scanDir(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (["data", "dist", ".git", "node_modules"].includes(ent.name)) continue;
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) scanDir(abs);
    else if (ent.isFile() && abs !== fileURLToPath(import.meta.url)) {
      const content = fs.readFileSync(abs, "utf8");
      for (const re of forbiddenPatterns) {
        assert(!re.test(content), `隐私/本机路径泄漏扫描命中 ${re} in ${abs}`);
      }
    }
  }
}
scanDir(ROOT);
console.log("PASS [8/9] P2 deterministic guards, quote/greeting verify, cost calc & ZERO personal/path leaks across repo");

// ---------- 9. v1.2.0：同公司上限 maxPerCompany=2 + 可选黑名单开关 + 模板占位符保持未配置 + agy_cli mock ----------
const { normalizeProfile } = require(path.join(ROOT, "lib/rules.js"));
const blankTpl = getProfileTemplate("blank-template");
assert(normalizeProfile(blankTpl.profile).profileConfigured === false, "未替换模板占位符时应保持 profileConfigured=false");

const dbPathCap = path.join(os.tmpdir(), `boss-pub-cap-${process.pid}.sqlite`);
removeDb(dbPathCap);
db = new BossHunterDB(dbPathCap);
try {
  db.setConfig({
    profileConfigured: true,
    candidateSummary: "2027届软件工程本科，熟悉 Python 与后端开发。",
    tracks: ["后端开发"],
    jobMode: "formal_only",
    maxPerCompany: 2,
    strictOffTargetBlacklist: false
  });
  // strictOffTargetBlacklist=false 时不应误伤产品经理
  const pmCheck = db.ingestPage([{ title: "产品经理", company: "某金融公司", city: "上海", salary_text: "12-18K", job_url: "https://www.zhipin.com/job_detail/pm_ok.html" }]);
  assert(pmCheck.insertedCount === 1, "strictOffTargetBlacklist=false 时不应拦截非技术专业岗位");

  // 开启严格黑名单后应拦截产品经理
  db.setConfig({ strictOffTargetBlacklist: true });
  const pmBlocked = db.ingestPage([{ title: "AI产品经理", company: "某科技", city: "上海", salary_text: "12-18K", job_url: "https://www.zhipin.com/job_detail/pm_blk.html" }]);
  assert(pmBlocked.preFilteredCount === 1, "strictOffTargetBlacklist=true 时应拦截 AI产品经理");

  // 同公司最多 2 次硬防线（忽略空格与大小写）
  db.setConfig({ strictOffTargetBlacklist: false, maxPerCompany: 2 });
  db.ingestPage([
    { title: "后端A", company: "Acme Corp", city: "上海", salary_text: "15-20K", job_url: "https://www.zhipin.com/job_detail/cap_1.html" },
    { title: "后端B", company: "acme corp", city: "上海", salary_text: "15-20K", job_url: "https://www.zhipin.com/job_detail/cap_2.html" },
    { title: "后端C", company: "ACMECORP", city: "上海", salary_text: "15-20K", job_url: "https://www.zhipin.com/job_detail/cap_3.html" }
  ]);
  db.db.prepare("UPDATE jobs SET status = 'shortlisted', llm_score = 88 WHERE job_key IN ('boss:cap_1','boss:cap_2','boss:cap_3')").run();
  assert(db.reserveAttempt("boss:cap_1").reserved, "第 1 次预占应成功");
  db.recordResult({ job_key: "boss:cap_1", status: "applied" });
  assert(db.reserveAttempt("boss:cap_2").reserved, "第 2 次预占应成功");
  db.recordResult({ job_key: "boss:cap_2", status: "applied" });
  assert(!db.reserveAttempt("boss:cap_3").reserved, "第 3 次（同公司忽略大小写/空格）应被 maxPerCompany=2 拦截");
  const capIng = db.ingestPage([{ title: "后端D", company: " acme corp ", city: "上海", salary_text: "15-20K", job_url: "https://www.zhipin.com/job_detail/cap_4.html" }]);
  assert(capIng.preFilteredCount === 1 && capIng.preFiltered[0].reason.includes("2/2"), "ingestPage 应直接拦截已满 2/2 的公司");

  // agy_cli mock 模式校验
  const agyOut = await judgeJobsBatch(
    [{ job_key: "boss:agy1", title: "Python后端开发", company: "某公司", jd_text: "负责Python后端开发接口服务。" }],
    {
      profile: { profileConfigured: true, candidateEducation: "本科", candidateCohort: "27", candidateSummary: "2027届软件工程本科，熟悉 Python 与后端开发。", tracks: ["后端开发"] },
      judgeMode: "agy_cli",
      agyCaller: async () => ({
        text: JSON.stringify({ results: [{ job_key: "boss:agy1", decision: "pass", score: 88, track: "后端开发", reason: "高度匹配", needs_salary_check: false, jd_quote: "负责Python后端开发接口服务", resume_quote: "熟悉 Python 与后端开发", custom_greeting: "您好，我是2027届软件工程本科，熟悉Python与后端开发，期待交流。" }] }),
        model: "gemini-helium-high",
        effort: "high",
        usage: { prompt_tokens: 1200, completion_tokens: 180 }
      })
    }
  );
  assert(agyOut.provider === "agy_cli" && agyOut.results[0].decision === "pass" && agyOut.results[0].quote_verified === true, "agy_cli mock 模式判单异常");
  console.log("PASS [9/9] v1.2.0 maxPerCompany=2, blacklist toggle, placeholder guard & agy_cli mock");
} finally {
  db.close();
  removeDb(dbPathCap);
}

console.log("ALL 9/9 UNIVERSAL MULTI-MAJOR SELFTEST SUITES PASSED");
