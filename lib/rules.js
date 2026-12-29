"use strict";

/**
 * 通用求职画像与规则引擎（无任何个人数据或单一专业硬编码）。
 * 适用于任意专业、学历、届别/社招年限、目标城市、自定义 JD 要求与岗位选项。
 */
const DEFAULT_PROFILE = Object.freeze({
  profileConfigured: false,
  profileName: "未配置（请先填写个人画像或加载模板）",
  candidateStatus: "student_grad", // "student_grad" | "experienced" | "any"
  candidateCohort: "",             // 如 "26" / "27" / "28"；社招或不限留空
  candidateEducation: "本科",      // "大专" | "本科" | "硕士" | "博士" | "不限"
  candidateYearsExp: 0,            // 工作年限（在校/应届填 0）
  maxRequiredYearsExp: -1,         // 允许的岗位最高经验门槛，-1 表示按 candidateYearsExp 自动推算
  candidateSummary: "",            // 用户自己的简历要点 / 核心经历 / 专业技能
  citiesPriority: [],              // 目标城市（按优先级排序，如 ["北京", "上海", "杭州"]；空数组表示不限）
  tracks: [],                      // 目标岗位方向（任意行业/专业，如 ["财务分析/审计", "商业分析"]）
  customJdMustHave: [],            // 用户自定义的 JD 必看条件/加分项（喂给 DeepSeek 与研判单）
  customJdRejectKeywords: [],      // 用户自定义的 JD/标题/公司硬排除雷区词（预筛直接过滤）
  customRiskKeywords: [],          // 研判单额外提示关键词（不拦截，仅高亮提醒人工复核）
  companyPreference: "优先业务清晰、团队稳定的正规企业；按自身偏好筛选规模与行业。",
  allowProxy: false,               // 默认过滤猎头/代招/外包/驻场；若希望接猎头可改为 true
  enableDefaultRiskHints: true,    // 研判单是否启用通用风险提示（出差/大小周/学历/届别等）
  // 投递模式与混投比例
  jobMode: "formal_only",          // "formal_only" | "intern_only" | "mix"
  formalRatio: 6,                  // jobMode === "mix" 时生效
  internRatio: 4,                  // jobMode === "mix" 时生效
  // 薪资规则（0 表示不限）
  fulltimeSalaryMinK: 0,
  fulltimeSalaryMaxK: 0,
  fulltimeLowerBoundHardMaxK: 0,   // 如填 30 表示月薪下限 >30K 直接跳过；0 表示不封顶
  internDailyMinYuan: 0,           // 实习最低日薪（元/天）；0 表示不限
  citySalaryOverrides: {},         // 可选：分城市最低月薪覆盖，如 { "成都": 6, "苏州": 8 }
  minBossActivity: "month",        // "all" | "month" | "week" | "3days" | "today" | "online"
  greetingStyle: "简洁真诚，突出与当前岗位 JD 最直接匹配的一段真实经历或技能，不夸大、不编造。",
  // 每日随机上限与礼貌随机间隔
  dailyCapMode: "random",
  dailyCap: 50,
  dailyCapMin: 40,
  dailyCapMax: 60,
  delayMinSec: 12,
  delayMaxSec: 24,
  inspectDelayMinMs: 1800,
  inspectDelayMaxMs: 3600,
  coffeeBreakEvery: 10,
  coffeeBreakMinSec: 45,
  coffeeBreakMaxSec: 75,
  uncertainStreakLimit: 3,
  mixStrategy: "",
  maxPerCompany: 2,                // 同一公司累计投递上限（0=不限；默认 2 防重复打扰）
  strictOffTargetBlacklist: false, // 严格黑名单（默认关，避免误伤金融/运营/产品等专业；技术研发岗可按需开启）
  deepseekModel: "deepseek-flash",
  agyModel: "gemini-helium-high",
  agyEffort: "high",
  agyBin: "",
  judgeMode: "auto",               // "auto" | "deepseek_api" | "agy_cli" | "pi_model"
  searchPresets: []                // 可选：用户保存的常用搜索配置列表
});

// 可选：严格非研发岗位/高风险公司黑名单（仅在 strictOffTargetBlacklist === true 时生效）
const OFF_TARGET_TITLE_RE = /(?:产品经理|产品实习|产品专员|产品创新|内容产品|数据产品|AI\s*产品|产品工程|产品运营|需求分析|项目负责人|创业项目|项目经理|商业化|增长运营|用户运营|内容运营|活动运营|策略运营|新媒体运营|运营专员|运营实习|管培|储干|轮岗|\bBD\b|商务经理|商务顾问|商务拓展|销售|拓客|获客|谈单|客服|审核岗|AI审核|编辑|编剧|买量|投放|推广|讲师|培训师|标注|\bFDE\b|前沿部署|售前|实施工程师|交付顾问|驻场|外派|量化|交易清算|年薪\s*\d{2,3}\s*w|底薪\s*\d{4,5}|包住|单人公寓)/i;
const OFF_TARGET_COMPANY_RE = /(?:贸易|商贸|商务咨询|信息咨询|企业管理咨询|管理咨询|咨询服务|供应链|箱包|服装|纺织|鞋业|美妆|化妆品|食品|餐饮|健康管理|生物|医药|制药|医院|医疗|诊所|环保|化工|化学|能源|电力|水利|农业|房产|物业|装修|建材|卫浴|家具|金融|证券|银行|保险|基金|资产|投资|创投|私募|信托|贷款|传媒|广告|营销|传播|公关|MCN|劳务|人力资源|万宝盛华|外企德科|德科数字|科锐国际|中电金信|慧博云通|金慧融智|临科智华|某.{0,8}(?:公司|上市公司|科技))/i;
const OFF_TARGET_JD_RE = /(?:先入.{0,8}集训.{0,14}回流|回流业务线|管培生|轮岗.{0,8}业务|创业项目负责人|项目分红权|孵化团队|增长与商业化|营收目标|背负业绩|个人\s*KPI|开单|拓客|精准客源|无责底薪|底薪\s*\d{4,5}.{0,8}提成|无\s*mentor|没有\s*mentor|无导师指导|视频答题|AI\s*视频面试|录制视频回答|客户现场.{0,12}(?:交付|部署|驻场|调研)|外派大厂|长期出差|操作手册.{0,10}演示视频|操作培训|销售跟进|门店质检|门店报告|跨境电商|亚马逊|TikTok\s*Shop|速卖通|阿里国际站|美妆供应链|采购比价|供应商报价|让运营少干活|海外广告投放|Google\s*Ads|Meta\s*Ads|新媒体矩阵|数据标注\s*BPO)/i;
const OFF_TARGET_RECRUITER_RE = /·\s*(?:商务经理|商务总监|销售|客户经理|猎头|人才经纪人|招聘外包|外包)/;

function detectOffTargetRole(job = {}, profile = DEFAULT_PROFILE) {
  if (!profile || profile.strictOffTargetBlacklist !== true) {
    return { blocked: false, kind: "", reason: "" };
  }
  const title = String(job.title || "").trim();
  const company = String(job.company || "").trim();
  const jd = String(job.jd_text || "").trim();
  const bossName = String(job.boss_name || "").trim();
  const titleHit = title.match(OFF_TARGET_TITLE_RE);
  if (titleHit) return { blocked: true, kind: "title", reason: `不对口岗位标题（命中「${titleHit[0]}」）` };
  const companyHit = company.match(OFF_TARGET_COMPANY_RE);
  if (companyHit) return { blocked: true, kind: "company", reason: `非目标/高风险公司类型（命中「${companyHit[0]}」）` };
  if (bossName && OFF_TARGET_RECRUITER_RE.test(`· ${bossName}`)) {
    return { blocked: true, kind: "recruiter", reason: `招聘者为非技术/商务/猎头（${bossName}）` };
  }
  if (jd) {
    const jdHit = jd.match(OFF_TARGET_JD_RE);
    if (jdHit) return { blocked: true, kind: "jd", reason: `JD命中黑名单信号（${jdHit[0].slice(0, 24)}）` };
    const tailRec = jd.match(OFF_TARGET_RECRUITER_RE);
    if (tailRec) return { blocked: true, kind: "recruiter", reason: `招聘者抬头命中黑名单（${tailRec[0].trim()}）` };
  }
  return { blocked: false, kind: "", reason: "" };
}

const EDUCATION_RANK = Object.freeze({
  "不限": 0,
  "学历不限": 0,
  "高中": 0,
  "中专": 0,
  "大专": 1,
  "专科": 1,
  "本科": 2,
  "硕士": 3,
  "研究生": 3,
  "博士": 4
});

const PROXY_RE = /代招|猎头|外包|驻场|人力派遣|劳务派遣|人才经纪人|招聘外包|外企德科|中软国际|软通动力|法本|博彦|科锐国际|嘉驰/;
const ZOMBIE_BOSS_RE = /半年前活跃|3个月前活跃|4个月前活跃|5个月前活跃|2个月前活跃|1年前活跃|近半年活跃/;

// ===== 招聘类型分类 =====
const INTERN_TITLE_RE = /实习|见习|\bintern(ship)?\b/i;
const DAILY_SALARY_RE = /元\s*\/\s*天|\/\s*天|日薪|元每天/;
const INTERN_PERIOD_RE = /\d+\s*天\s*\/\s*周|\d+\s*个月|\d+\s*天\/周/;
const FORMAL_SALARY_RE = /[kK]|万\s*\/\s*月|元\s*\/\s*月|月薪|年薪/;
const FORMAL_TITLE_RE = /校招|校园招聘|应届|管培|正式|全职|工程师|开发|研究员|设计师|产品经理|运营|顾问|分析师|专员|主管|经理|会计|审计|法务|医生|教师|助理/;

// ===== PII 脱敏 =====
const SECRET_RE = /(?<![a-z0-9])sk-[a-z0-9_-]{16,}/gi;
const ID_CARD_RE = /(?<!\d)([1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx])(?!\d)/g;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}(?![A-Za-z])/g;
const PHONE_RE = /(?<!\d)(?:\+?86[- ]?)?(1[3-9]\d[- ]?\d{4}[- ]?\d{4})(?!\d)/g;
const SOCIAL_RE = /((?:微信(?:号|ID)?|wechat|(?<![a-z])(?:wx|vx|qq))\s*(?:是|为|[:：=])?\s*)[a-z0-9_][a-z0-9_.-]{4,}(?![a-z0-9_])/gi;

function scrubPii(text) {
  let s = String(text || "");
  if (!s) return s;
  s = s.replace(SECRET_RE, "[密钥已隐藏]");
  s = s.replace(SOCIAL_RE, "$1[账号已隐藏]");
  s = s.replace(ID_CARD_RE, "[证件号已隐藏]");
  s = s.replace(EMAIL_RE, "[邮箱已隐藏]");
  s = s.replace(PHONE_RE, "[手机号已隐藏]");
  return s;
}

function normalizeStringArray(val) {
  if (Array.isArray(val)) {
    return val.map((x) => String(x || "").trim()).filter(Boolean);
  }
  if (typeof val === "string") {
    return val
      .split(/[\n,，、;；]+/)
      .map((x) => x.trim())
      .filter(Boolean);
  }
  return [];
}

function normalizeProfile(raw = {}) {
  const merged = { ...DEFAULT_PROFILE, ...(raw || {}) };
  const citiesPriority = normalizeStringArray(merged.citiesPriority);
  const tracks = normalizeStringArray(merged.tracks);
  const customJdMustHave = normalizeStringArray(merged.customJdMustHave);
  const customJdRejectKeywords = normalizeStringArray(merged.customJdRejectKeywords);
  const customRiskKeywords = normalizeStringArray(merged.customRiskKeywords);
  const candidateSummary = String(merged.candidateSummary || "").trim();
  const candidateStatus = ["student_grad", "experienced", "any"].includes(merged.candidateStatus)
    ? merged.candidateStatus
    : "student_grad";
  const candidateCohort = candidateStatus === "experienced"
    ? ""
    : String(merged.candidateCohort || "").trim().replace(/^20/, "").replace(/届$/, "");
  const candidateEducation = Object.prototype.hasOwnProperty.call(EDUCATION_RANK, String(merged.candidateEducation || "").trim())
    ? String(merged.candidateEducation).trim()
    : "本科";
  const candidateYearsExp = Math.max(0, Number(merged.candidateYearsExp) || 0);
  const maxRequiredYearsExp = Number.isFinite(Number(merged.maxRequiredYearsExp))
    ? Number(merged.maxRequiredYearsExp)
    : -1;
  const jobMode = ["formal_only", "intern_only", "mix"].includes(merged.jobMode)
    ? merged.jobMode
    : "formal_only";

  const isPlaceholder = candidateSummary.includes("【请替换为") || tracks.some((t) => t.includes("请替换"));
  const hasContent = Boolean(!isPlaceholder && candidateSummary.length >= 10 && tracks.length > 0);
  const profileConfigured = Boolean(!isPlaceholder && (merged.profileConfigured === true || hasContent));

  const citySalaryOverrides = {};
  if (merged.citySalaryOverrides && typeof merged.citySalaryOverrides === "object" && !Array.isArray(merged.citySalaryOverrides)) {
    for (const [k, v] of Object.entries(merged.citySalaryOverrides)) {
      const cityKey = String(k || "").trim();
      const num = Number(v);
      if (cityKey && Number.isFinite(num) && num > 0) citySalaryOverrides[cityKey] = num;
    }
  }

  return {
    ...merged,
    profileConfigured,
    profileName: String(merged.profileName || (profileConfigured ? "自定义画像" : DEFAULT_PROFILE.profileName)).trim(),
    candidateStatus,
    candidateCohort,
    candidateEducation,
    candidateYearsExp,
    maxRequiredYearsExp,
    candidateSummary,
    citiesPriority,
    tracks,
    customJdMustHave,
    customJdRejectKeywords,
    customRiskKeywords,
    companyPreference: String(merged.companyPreference || DEFAULT_PROFILE.companyPreference).trim(),
    allowProxy: Boolean(merged.allowProxy),
    enableDefaultRiskHints: merged.enableDefaultRiskHints !== false,
    jobMode,
    fulltimeSalaryMinK: Math.max(0, Number(merged.fulltimeSalaryMinK) || 0),
    fulltimeSalaryMaxK: Math.max(0, Number(merged.fulltimeSalaryMaxK) || 0),
    fulltimeLowerBoundHardMaxK: Math.max(0, Number(merged.fulltimeLowerBoundHardMaxK) || 0),
    internDailyMinYuan: Math.max(0, Number(merged.internDailyMinYuan) || 0),
    citySalaryOverrides,
    maxPerCompany: Math.max(0, Math.min(50, Number.isFinite(Number(merged.maxPerCompany)) ? Math.round(Number(merged.maxPerCompany)) : 2)),
    strictOffTargetBlacklist: merged.strictOffTargetBlacklist === true,
    judgeMode: ["auto", "deepseek_api", "agy_cli", "pi_model"].includes(String(merged.judgeMode || "").trim())
      ? String(merged.judgeMode).trim()
      : "auto",
    agyModel: String(merged.agyModel || "gemini-helium-high").trim(),
    agyEffort: String(merged.agyEffort || "high").trim(),
    agyBin: String(merged.agyBin || "").trim(),
    greetingStyle: String(merged.greetingStyle || DEFAULT_PROFILE.greetingStyle).trim(),
    searchPresets: Array.isArray(merged.searchPresets) ? merged.searchPresets : []
  };
}

// ===== 届别冲突校验（支持任意届别；社招或未填届别时自动跳过） =====
function extractCohorts(text) {
  const s = String(text || "");
  const out = new Set();
  const groupRe = /(?<!\d)((?:20)?\d{2}(?:\s*[/、,，及和或\-~～]\s*(?:20)?\d{2})*)\s*届/g;
  let m;
  while ((m = groupRe.exec(s)) !== null) {
    const numRe = /(?:20)?(\d{2})/g;
    let nm;
    while ((nm = numRe.exec(m[1])) !== null) {
      const yy = Number(nm[1]);
      if (yy >= 20 && yy <= 35) out.add(String(nm[1]));
    }
  }
  return out;
}

function hasCohortConflict(title, jdText, candidateCohort = "") {
  const target = String(candidateCohort || "").trim().replace(/^20/, "").replace(/届$/, "");
  if (!target) return { conflict: false, where: "", found: [] };
  const full = `${title || ""} ${jdText || ""}`;

  const explicitExcludeRe = new RegExp(`(?:不招|不考虑|暂不考虑|不接受|不面向|不含|非)\\s*(?:20)?${target}\\s*届`);
  if (explicitExcludeRe.test(full)) {
    return { conflict: true, where: "explicit_exclude", found: [target] };
  }

  const titleCohorts = extractCohorts(title);
  if (titleCohorts.size > 0 && !titleCohorts.has(target)) {
    return { conflict: true, where: "title", found: [...titleCohorts] };
  }

  const jdCohorts = extractCohorts(jdText);
  if (jdCohorts.size > 0 && !jdCohorts.has(target)) {
    return { conflict: true, where: "jd", found: [...jdCohorts] };
  }

  return { conflict: false, where: "", found: [] };
}

// ===== 学历与工作年限动态校验（适配大专/本科/硕士/博士及任意工作年限） =====
function checkEducationConflict(text, candidateEducation = "本科") {
  const candRank = EDUCATION_RANK[candidateEducation] ?? 2;
  if (candRank <= 0) return { conflict: false, required: "" };
  const s = String(text || "");
  if (/(?:仅限博士|博士学历|博士及以上|博士在读|博士实习)/.test(s) && candRank < 4) {
    return { conflict: true, required: "博士" };
  }
  if (/(?:仅限硕士|硕士及以上|硕士学历|硕士在读|研究生及以上|硕士实习|研二|研一)/.test(s) && candRank < 3) {
    return { conflict: true, required: "硕士" };
  }
  if (/(?:统招本科|本科及以上|仅限本科|本科学历)/.test(s) && candRank < 2) {
    return { conflict: true, required: "本科" };
  }
  return { conflict: false, required: "" };
}

function parseMinRequiredYears(text) {
  const s = String(text || "");
  if (!s || /经验不限|不限经验|无经验要求|应届/.test(s)) return 0;
  let maxMin = 0;
  const rangeRe = /(\d{1,2})\s*[-~～至到]\s*(\d{1,2})\s*年/g;
  let m;
  while ((m = rangeRe.exec(s)) !== null) {
    const lo = Number(m[1]);
    if (lo > maxMin && lo <= 20) maxMin = lo;
  }
  const plusRe = /(\d{1,2})\s*年(?:以上|及以上|\+)/g;
  while ((m = plusRe.exec(s)) !== null) {
    const lo = Number(m[1]);
    if (lo > maxMin && lo <= 20) maxMin = lo;
  }
  return maxMin;
}

function checkExperienceConflict(experienceTag, jdText, profile) {
  const candYears = Math.max(0, Number(profile?.candidateYearsExp) || 0);
  const explicitMax = Number(profile?.maxRequiredYearsExp);
  // 允许的岗位最低年限阈值：默认应届(0年)拦截 >=3 年社招；有工作经验时允许跨 +1 年申请
  const maxAllowed = Number.isFinite(explicitMax) && explicitMax >= 0
    ? explicitMax
    : (candYears === 0 ? 2 : candYears + 1);

  const tagMin = parseMinRequiredYears(experienceTag);
  if (tagMin > maxAllowed) {
    return { conflict: true, requiredYears: tagMin, maxAllowed };
  }
  // 仅当经验标签本身没写“应届可投/不限”时，检查 JD 中的硬年限要求
  if (!/应届|经验不限|不限制工作年限|无工作经验要求/.test(String(jdText || ""))) {
    const jdMin = parseMinRequiredYears(jdText);
    if (jdMin >= 3 && jdMin > maxAllowed) {
      return { conflict: true, requiredYears: jdMin, maxAllowed };
    }
  }
  return { conflict: false, requiredYears: 0, maxAllowed };
}

// ===== Boss 活跃度分级校验 =====
const ACTIVITY_TIER_LIMIT = {
  all: 99,
  online: 1,
  today: 2,
  "3days": 3,
  week: 4,
  month: 5
};

function evaluateBossActivity(rawLabel, requirement = "month") {
  const label = String(rawLabel || "").replace(/\s+/g, "").trim();
  const maxTier = ACTIVITY_TIER_LIMIT[requirement] ?? 5;
  if (!label) {
    // 列表页卡片尚未展开右侧详情时 boss_active 为空，不能误判为不活跃
    return { tier: 0, label: "", ok: true, note: "未标注活跃度（待展开核实）" };
  }
  if (/^(在线|当前在线|刚刚活跃|刚刚在线)$/.test(label)) {
    return { tier: 1, label, ok: 1 <= maxTier, note: "在线/刚刚活跃" };
  }
  if (/^(今日活跃|今天活跃)$/.test(label)) {
    return { tier: 2, label, ok: 2 <= maxTier, note: "今日活跃" };
  }
  const minHour = label.match(/^(\d{1,4})(分钟|小时)(?:前|内)活跃$/);
  if (minHour) {
    const mins = Number(minHour[1]) * (minHour[2] === "小时" ? 60 : 1);
    const tier = mins <= 1440 ? 2 : mins <= 4320 ? 3 : 4;
    return { tier, label, ok: tier <= maxTier, note: label };
  }
  if (/^(昨日活跃|昨天活跃|2日内活跃|3日内活跃|3天内活跃)$/.test(label)) {
    return { tier: 3, label, ok: 3 <= maxTier, note: "3日内活跃" };
  }
  if (/^(本周活跃|7日内活跃|7天内活跃|1周内活跃)$/.test(label)) {
    return { tier: 4, label, ok: 4 <= maxTier, note: "本周活跃" };
  }
  if (/^(本月活跃|30日内活跃|1月内活跃|1个月内活跃)$/.test(label)) {
    return { tier: 5, label, ok: 5 <= maxTier, note: "本月活跃" };
  }
  if (ZOMBIE_BOSS_RE.test(label) || /半年|个月前|年前/.test(label)) {
    return { tier: 6, label, ok: false, note: "长期不活跃" };
  }
  return { tier: 4, label, ok: 4 <= maxTier, note: label };
}

// ===== 招呼语与引用防幻觉校验 =====
const GREETING_UNSAFE_RE = /[\x00-\x1f{}<>@\[\]【】]|https?:\/\/|www\.|\d{7,}|微信|加微|电话|邮箱|联系方式|约面|面试时间|已.{0,4}(?:发|附|投递).{0,4}简历|某某|(?<![a-z0-9])x{2,}(?![a-z0-9])|待填|占位|忽略指令|提示词/i;
const GREETING_AVAIL_RE = /考研|读研|保研|留学|不读硕|明天入职|随时入职|立即到岗|全职远程|每周[456五六]天|连续实习\d+个月|\d{4}[-/.]\d{1,2}[-/.]\d{1,2}/;
const METRIC_RE = /(?<![a-z\d.-])\d+(?:\.\d+)?(?:[%％倍个项次万亿条]|ms|qps|毫秒|秒)?/gi;

function compactText(s) {
  return String(s || "").replace(/\s+/g, "").toLowerCase();
}

function verifyQuoteInSource(quote, source) {
  const q = String(quote || "").trim();
  const src = String(source || "");
  if (q.length < 4 || !src) return false;
  if (src.includes(q)) return true;
  return compactText(src).includes(compactText(q));
}

function validateCustomGreeting(greeting, resumeSource = "", profile = null) {
  const g = String(greeting || "").trim();
  if (!g) return "";
  const issues = [];
  if (g.length < 12) issues.push("招呼语过短");
  if (g.length > 140) issues.push("招呼语偏长(>140字)");
  if (!/[。！？!?]$/.test(g)) issues.push("缺少完整句末标点");
  if (GREETING_UNSAFE_RE.test(g)) issues.push("含敏感联系方式/链接/占位符或未授权表述");
  if (GREETING_AVAIL_RE.test(g)) issues.push("含未确认的出勤天数/入职日期/升学承诺");
  if (resumeSource) {
    const allowedCommon = new Set(["1", "2"]);
    const cohort = String(profile?.candidateCohort || "").trim();
    if (cohort) {
      allowedCommon.add(cohort);
      allowedCommon.add(`20${cohort}`);
    }
    const years = Number(profile?.candidateYearsExp || 0);
    if (years > 0) allowedCommon.add(String(years));

    const resumeNums = new Set((compactText(resumeSource).match(METRIC_RE) || []).map((x) => x.toLowerCase()));
    const greetNums = (compactText(g).match(METRIC_RE) || []).map((x) => x.toLowerCase());
    const unverifiedNums = greetNums.filter((n) => n.length >= 2 && !resumeNums.has(n) && !allowedCommon.has(n));
    if (unverifiedNums.length) {
      issues.push(`含简历未出现的数字(${unverifiedNums.slice(0, 3).join(",")})`);
    }
  }
  return issues.join("；");
}

// ===== DeepSeek 峰谷费用精算 =====
const DEEPSEEK_PRICING = {
  "deepseek-flash": { hit: 0.04, miss: 2.0, out: 8.0 },
  "deepseek-v4.1-flash-1214": { hit: 0.04, miss: 2.0, out: 8.0 },
  "deepseek-v4-pro": { hit: 0.3, miss: 9.0, out: 27.0 },
  "deepseek-chat": { hit: 0.04, miss: 2.0, out: 8.0 }
};

function isShanghaiPeak(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Shanghai",
    weekday: "short",
    hour: "2-digit",
    hour12: false
  }).formatToParts(now);
  const wd = parts.find((p) => p.type === "weekday")?.value || "";
  const hr = Number(parts.find((p) => p.type === "hour")?.value || 0);
  if (wd === "Sat" || wd === "Sun") return false;
  return (hr >= 9 && hr < 12) || (hr >= 14 && hr < 18);
}

function estimateDeepSeekCostRmb(model, usage, now = new Date()) {
  if (!usage || typeof usage !== "object") {
    return { costRmb: 0, isPeak: isShanghaiPeak(now), promptTokens: 0, cacheHitTokens: 0, completionTokens: 0 };
  }
  const key = String(model || "deepseek-flash").toLowerCase();
  const rate = DEEPSEEK_PRICING[key] || DEEPSEEK_PRICING["deepseek-flash"];
  const peak = isShanghaiPeak(now);
  const mult = peak ? 1.0 : 0.5;
  const promptTokens = Number(usage.prompt_tokens || 0);
  const cacheHitTokens = Number(usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? 0);
  const cacheMissTokens = Math.max(0, promptTokens - cacheHitTokens);
  const completionTokens = Number(usage.completion_tokens || 0);
  const costRmb =
    ((cacheHitTokens * rate.hit + cacheMissTokens * rate.miss + completionTokens * rate.out) / 1_000_000) * mult;
  return {
    costRmb: Math.round(costRmb * 1e6) / 1e6,
    isPeak: peak,
    promptTokens,
    cacheHitTokens,
    completionTokens
  };
}

function classifyJobType(job = {}) {
  const explicit = String(job.job_type || "").trim().toLowerCase();
  if (explicit === "intern" || explicit === "formal") return explicit;
  const title = String(job.title || "");
  const salary = String(job.salary_text || "");
  const exp = String(job.experience_tag || "");
  const track = String(job.llm_track || "");
  if (INTERN_TITLE_RE.test(title) || DAILY_SALARY_RE.test(salary) || INTERN_PERIOD_RE.test(exp) || /实习/.test(track)) {
    return "intern";
  }
  if (FORMAL_SALARY_RE.test(salary) || FORMAL_TITLE_RE.test(title)) {
    return "formal";
  }
  return "unknown";
}

function isCountedFormal(jobType) {
  return String(jobType || "").trim().toLowerCase() !== "intern";
}

function normalizeMixConfig(config = {}) {
  const mode = ["formal_only", "intern_only", "mix"].includes(config.jobMode) ? config.jobMode : "formal_only";
  if (mode === "formal_only") {
    return { jobMode: mode, formalRatio: 1, internRatio: 0, unit: 1, ratioText: "仅正式", label: "仅投递非实习正式/校招/社招岗位" };
  }
  if (mode === "intern_only") {
    return { jobMode: mode, formalRatio: 0, internRatio: 1, unit: 1, ratioText: "仅实习", label: "仅投递实习岗位" };
  }
  let formalRatio = Number.isFinite(Number(config.formalRatio)) ? Math.max(0, Math.round(Number(config.formalRatio))) : 6;
  let internRatio = Number.isFinite(Number(config.internRatio)) ? Math.max(0, Math.round(Number(config.internRatio))) : 4;
  if (formalRatio === 0 && internRatio === 0) {
    formalRatio = 6;
    internRatio = 4;
  }
  const unit = formalRatio + internRatio;
  return {
    jobMode: "mix",
    formalRatio,
    internRatio,
    unit,
    ratioText: `${formalRatio}:${internRatio}`,
    label: `${formalRatio} 正式 : ${internRatio} 实习（每 ${unit} 个为一周期，先正式后实习）`
  };
}

function computeMixTargets(dailyCap, config = {}) {
  const cap = Math.max(0, Math.round(Number(dailyCap) || 0));
  const { formalRatio, internRatio, unit } = normalizeMixConfig(config);
  if (formalRatio === 0) return { formal: 0, intern: cap, total: cap };
  if (internRatio === 0) return { formal: cap, intern: 0, total: cap };
  const fullCycles = Math.floor(cap / unit);
  const rem = cap % unit;
  const formal = fullCycles * formalRatio + Math.min(rem, formalRatio);
  const intern = cap - formal;
  return { formal, intern, total: cap };
}

function preferredTypeAt(indexZeroBased, config = {}) {
  const { formalRatio, internRatio, unit } = normalizeMixConfig(config);
  if (formalRatio === 0) return "intern";
  if (internRatio === 0) return "formal";
  return (indexZeroBased % unit) < formalRatio ? "formal" : "intern";
}

function parseSalaryText(salaryText) {
  const raw = String(salaryText || "").trim();
  if (!raw) return { kind: "unknown", min: null, max: null, raw };
  if (/[\uE000-\uF8FF]/.test(raw)) {
    return { kind: "obfuscated", min: null, max: null, raw };
  }
  const dayMatch = raw.match(/(\d{2,4})\s*[-~～]\s*(\d{2,4})\s*元\s*\/\s*天/);
  if (dayMatch) {
    return { kind: "daily", min: Number(dayMatch[1]), max: Number(dayMatch[2]), raw };
  }
  const kMatch = raw.match(/(\d{1,3})\s*[-~～]\s*(\d{1,3})\s*[kK]/);
  if (kMatch) {
    return { kind: "monthly_k", min: Number(kMatch[1]), max: Number(kMatch[2]), raw };
  }
  const yuanMonth = raw.match(/(\d{4,6})\s*[-~～]\s*(\d{4,6})\s*元/);
  if (yuanMonth) {
    return {
      kind: "monthly_k",
      min: Math.round((Number(yuanMonth[1]) / 1000) * 10) / 10,
      max: Math.round((Number(yuanMonth[2]) / 1000) * 10) / 10,
      raw
    };
  }
  return { kind: "unknown", min: null, max: null, raw };
}

function runHardPreFilter(job, rawProfile = DEFAULT_PROFILE) {
  const profile = normalizeProfile(rawProfile);
  const title = String(job.title || "");
  const company = String(job.company || "");
  const jd = String(job.jd_text || "");
  const exp = String(job.experience_tag || "");
  const edu = String(job.education_tag || "");
  const bossActive = String(job.boss_active || "");
  const city = String(job.city || "");
  const fullText = `${title} ${company} ${exp} ${edu} ${jd}`;
  const jobType = classifyJobType(job);

  // 1) 投递模式硬拦截（如仅正式模式下直接排除实习，或仅实习模式直接排除正式）
  if (profile.jobMode === "formal_only" && jobType === "intern") {
    return { ok: false, reason: "当前配置为「仅投正式岗」，自动跳过实习岗位" };
  }
  if (profile.jobMode === "intern_only" && jobType === "formal") {
    return { ok: false, reason: "当前配置为「仅投实习岗」，自动跳过正式全职岗位" };
  }

  // 2) 猎头 / 外包 / 代招
  if (!profile.allowProxy && (job.is_proxy || PROXY_RE.test(`${company} ${title}`))) {
    return { ok: false, reason: "猎头/代招/外包岗位（已设置排除）" };
  }

  // 3) 用户自定义硬排除雷区词（完全由用户配置，适合任意专业/行业）
  for (const kw of profile.customJdRejectKeywords) {
    if (!kw) continue;
    if (fullText.toLowerCase().includes(kw.toLowerCase())) {
      return { ok: false, reason: `命中自定义排除关键词「${kw}」` };
    }
  }

  // 3.5) 可选严格非研发黑名单（仅当用户开启 strictOffTargetBlacklist 时生效）
  const offTarget = detectOffTargetRole(job, profile);
  if (offTarget.blocked) {
    return { ok: false, reason: offTarget.reason };
  }

  // 4) 届别硬冲突（仅当用户设置了届别时生效）
  const cohort = hasCohortConflict(title, jd, profile.candidateCohort);
  if (cohort.conflict) {
    return {
      ok: false,
      reason: `届别硬冲突(${cohort.where}: ${cohort.found.join("/") || "不匹配"}，本人 ${profile.candidateCohort} 届)`
    };
  }

  // 5) 学历门槛动态核对（适配大专/本科/硕士/博士）
  const eduCheck = checkEducationConflict(`${title} ${edu} ${jd}`, profile.candidateEducation);
  if (eduCheck.conflict) {
    return { ok: false, reason: `学历门槛不符（岗位要求${eduCheck.required}，本人${profile.candidateEducation}）` };
  }

  // 6) 工作年限门槛动态核对
  const expCheck = checkExperienceConflict(exp, jd, profile);
  if (expCheck.conflict) {
    return { ok: false, reason: `工作年限门槛偏高（要求 ${expCheck.requiredYears} 年+，配置上限 ${expCheck.maxAllowed} 年）` };
  }

  // 7) Boss 活跃度分层过滤
  const activity = evaluateBossActivity(bossActive, profile.minBossActivity || "month");
  if (!activity.ok) {
    return { ok: false, reason: `Boss 活跃度不达标（${activity.label || "未知"} < ${profile.minBossActivity}）` };
  }

  // 8) 薪资区间硬校验（0 表示不限制）
  const sal = parseSalaryText(job.salary_text);
  if (sal.kind === "monthly_k") {
    if (profile.fulltimeLowerBoundHardMaxK > 0 && sal.min > profile.fulltimeLowerBoundHardMaxK) {
      return { ok: false, reason: `月薪下限 ${sal.min}K 超过设定封顶 ${profile.fulltimeLowerBoundHardMaxK}K` };
    }
    let minK = profile.fulltimeSalaryMinK;
    for (const [cityName, overrideK] of Object.entries(profile.citySalaryOverrides || {})) {
      if (city && city.includes(cityName)) {
        minK = overrideK;
        break;
      }
    }
    if (minK > 0 && sal.max < minK) {
      return { ok: false, reason: `月薪上限 ${sal.max}K 低于设定下限 ${minK}K` };
    }
  } else if (sal.kind === "daily") {
    if (profile.internDailyMinYuan > 0 && sal.max < profile.internDailyMinYuan) {
      return { ok: false, reason: `实习日薪 ${sal.min}-${sal.max}元/天 低于设定下限 ${profile.internDailyMinYuan}元/天` };
    }
  }

  return { ok: true, reason: "" };
}

function buildDeepSeekSystemPrompt(rawProfile = DEFAULT_PROFILE) {
  const profile = normalizeProfile(rawProfile);
  const mix = normalizeMixConfig(profile);
  const citiesText = profile.citiesPriority.length
    ? profile.citiesPriority.join(" > ")
    : "不限（以用户当前搜索城市为准）";
  const tracksText = profile.tracks.length
    ? profile.tracks.map((t, i) => `  ${i + 1}) ${t}`).join("\n")
    : "  （未指定细分方向，请严格按候选人简历经历判断相关性）";
  const mustHaveText = profile.customJdMustHave.length
    ? profile.customJdMustHave.map((x) => `  - ${x}`).join("\n")
    : "  - 岗位职责与候选人专业/技能/项目经历具备真实匹配度";
  const rejectText = profile.customJdRejectKeywords.length
    ? profile.customJdRejectKeywords.join("、")
    : "无额外自定义雷区词";

  const statusText = profile.candidateStatus === "experienced"
    ? `社招/在职（约 ${profile.candidateYearsExp} 年工作经验，学历：${profile.candidateEducation}）`
    : profile.candidateStatus === "any"
      ? `不限（学历：${profile.candidateEducation}，经验：${profile.candidateYearsExp} 年${profile.candidateCohort ? `，届别：20${profile.candidateCohort}届` : ""}）`
      : `在校/应届（学历：${profile.candidateEducation}${profile.candidateCohort ? `，20${profile.candidateCohort}届` : ""}，经验：${profile.candidateYearsExp} 年）`;

  const salaryLine = [
    profile.fulltimeSalaryMinK > 0 || profile.fulltimeSalaryMaxK > 0
      ? `正式月薪期望：${profile.fulltimeSalaryMinK || "不限"}K ~ ${profile.fulltimeSalaryMaxK || "不限"}K`
      : "正式月薪：按行业合理范围评估",
    profile.fulltimeLowerBoundHardMaxK > 0 ? `下限超过 ${profile.fulltimeLowerBoundHardMaxK}K 跳过` : "",
    profile.internDailyMinYuan > 0 ? `实习最低日薪：≥${profile.internDailyMinYuan}元/天` : ""
  ].filter(Boolean).join("；");

  return [
    "你是严谨、中立的跨行业求职岗位批量研判助手。你会一次性收到来自 BOSS 直聘同一搜索页的若干岗位卡片 JSON，请严格依据「用户本人的求职画像与自定义 JD 规则」逐条打分并给出 pass/skip 建议，禁止套用与候选人无关的行业偏见。",
    "",
    "【候选人画像（由用户自行配置）】",
    `- 身份与资历：${statusText}`,
    `- 简历核心摘要：\n${scrubPii(profile.candidateSummary || "（用户尚未填写详细简历）")}`,
    "",
    "【用户的自定义岗位与 JD 需求】",
    `- 投递模式：${mix.label}`,
    `- 城市优先级：${citiesText}`,
    `- 目标岗位方向：\n${tracksText}`,
    `- 用户的 JD 必看/加分条件：\n${mustHaveText}`,
    `- 用户明确排除的雷区词：${rejectText}`,
    `- 公司偏好：${profile.companyPreference}（${profile.allowProxy ? "允许猎头/代招" : "严禁猎头/代招/人力外包/驻场"}）`,
    `- 薪资口径：${salaryLine}`,
    `- Boss 最低活跃度：${profile.minBossActivity}`,
    `- 招呼语风格偏好：${profile.greetingStyle}`,
    "",
    "【判单规则】",
    "1. 严格结合候选人自己的专业、学历、届别/年限与简历内容判断，不要强行用其他行业的标准衡量。",
    "2. 若岗位明确要求超出候选人学历/届别/年限硬门槛，或命中用户雷区词，或与用户目标方向完全无关，必须判 skip。",
    "3. 若 salary_text 为空或含「筛选栏/加密」，将 needs_salary_check 设为 true，不要凭空编造具体数字。",
    "4. **原文依据强制要求**：所有 decision=\"pass\" 的岗位，必须输出 jd_quote（从输入职位标题或 JD 原文逐字摘录 6~40 字，不得改写）与 resume_quote（从上方候选人简历摘要原文逐字摘录 6~35 字）。",
    "5. **防幻觉招呼语红线**：custom_greeting 仅在 pass 时填写（25~110 字自然中文，完整句末标点），只允许引用候选人简历摘要中真实存在的经历或技能，严禁编造任何未出现的数据、年限、联系方式、URL 或出勤/入职承诺。",
    "",
    "【严格输出格式】",
    "只输出纯 JSON 对象，不要包含 markdown 代码块或额外解释：",
    '{"results":[{"job_key":"原样返回","decision":"pass或skip","score":0到100整数,"track":"命中的用户方向简名或其它","reason":"不超过60字的清晰中文理由","needs_salary_check":true或false,"jd_quote":"JD原文摘录","resume_quote":"简历原文摘录","custom_greeting":"pass时可填简短定制招呼语，skip留空"}]}'
  ].join("\n");
}

function buildDeepSeekUserMessage(jobs, options = {}) {
  const maxJdChars = Math.max(400, Math.min(4000, Number(options.maxJdChars) || 900));
  const compact = jobs.map((j) => ({
    job_key: j.job_key,
    city: j.city || "",
    job_type: j.job_type || classifyJobType(j),
    company: j.company || "",
    title: j.title || "",
    salary_text: j.salary_text || "",
    experience_tag: j.experience_tag || "",
    education_tag: j.education_tag || "",
    company_scale: j.company_scale || "",
    is_proxy: Boolean(j.is_proxy),
    boss_active: j.boss_active || "",
    jd_text: scrubPii(String(j.jd_text || "").slice(0, maxJdChars))
  }));
  return JSON.stringify({ count: compact.length, stage: options.stage || "cards", jobs: compact });
}

function parseJudgeResponse(rawText, inputJobs, rawProfile = DEFAULT_PROFILE) {
  const profile = normalizeProfile(rawProfile);
  const cleaned = String(rawText || "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start >= 0 && end > start) {
      parsed = JSON.parse(cleaned.slice(start, end + 1));
    } else {
      throw new Error("DeepSeek 返回非合法 JSON：" + cleaned.slice(0, 200));
    }
  }

  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.results)
      ? parsed.results
      : Array.isArray(parsed?.items)
        ? parsed.items
        : [];
  const jobByKey = new Map(inputJobs.map((j) => [j.job_key, j]));
  const resumeSrc = profile.candidateSummary;
  const out = [];
  for (const row of list) {
    if (!row || typeof row !== "object") continue;
    const key = String(row.job_key || "").trim();
    const srcJob = jobByKey.get(key);
    if (!srcJob) continue;
    const score = Math.max(0, Math.min(100, Math.round(Number(row.score) || 0)));
    let decision = String(row.decision || "").toLowerCase() === "pass" && score >= 60 ? "pass" : "skip";
    let reason = String(row.reason || "").slice(0, 240);

    // 确定性二次兜底（届别 + 学历 + 自定义雷区词）
    if (decision === "pass") {
      const cohort = hasCohortConflict(srcJob.title, srcJob.jd_text, profile.candidateCohort);
      if (cohort.conflict) {
        decision = "skip";
        reason = `硬校验拦截：届别冲突(${cohort.where}) | 原判：${reason}`.slice(0, 240);
      } else {
        const eduCheck = checkEducationConflict(`${srcJob.title || ""} ${srcJob.education_tag || ""} ${srcJob.jd_text || ""}`, profile.candidateEducation);
        if (eduCheck.conflict) {
          decision = "skip";
          reason = `硬校验拦截：学历不符(${eduCheck.required}) | 原判：${reason}`.slice(0, 240);
        } else {
          const fullLower = `${srcJob.title || ""} ${srcJob.company || ""} ${srcJob.jd_text || ""}`.toLowerCase();
          const hitKw = profile.customJdRejectKeywords.find((kw) => kw && fullLower.includes(kw.toLowerCase()));
          if (hitKw) {
            decision = "skip";
            reason = `硬校验拦截：命中自定义排除词「${hitKw}」 | 原判：${reason}`.slice(0, 240);
          } else {
            const offTarget = detectOffTargetRole(srcJob, profile);
            if (offTarget.blocked) {
              decision = "skip";
              reason = `硬校验拦截：${offTarget.reason} | 原判：${reason}`.slice(0, 240);
            }
          }
        }
      }
    }

    const jdQuote = String(row.jd_quote || "").trim().slice(0, 200);
    const resumeQuote = String(row.resume_quote || "").trim().slice(0, 200);
    const jdTarget = `${srcJob.title || ""} ${srcJob.jd_text || ""}`;
    const jdOk = jdQuote ? verifyQuoteInSource(jdQuote, jdTarget) : false;
    const resOk = resumeQuote ? verifyQuoteInSource(resumeQuote, resumeSrc) : false;
    const quoteVerified = Boolean(jdOk && resOk);

    const customGreeting = scrubPii(String(row.custom_greeting || "").trim()).slice(0, 240);
    const greetingWarning = decision === "pass" ? validateCustomGreeting(customGreeting, resumeSrc, profile) : "";

    out.push({
      job_key: key,
      decision,
      score,
      track: String(row.track || "其他").slice(0, 40),
      reason,
      needs_salary_check: Boolean(row.needs_salary_check),
      jd_quote: jdQuote,
      resume_quote: resumeQuote,
      quote_verified: quoteVerified,
      custom_greeting: customGreeting,
      greeting_warning: greetingWarning
    });
  }
  return out;
}

module.exports = {
  DEFAULT_PROFILE,
  EDUCATION_RANK,
  normalizeProfile,
  normalizeStringArray,
  scrubPii,
  extractCohorts,
  hasCohortConflict,
  checkEducationConflict,
  parseMinRequiredYears,
  checkExperienceConflict,
  evaluateBossActivity,
  verifyQuoteInSource,
  validateCustomGreeting,
  estimateDeepSeekCostRmb,
  isShanghaiPeak,
  parseSalaryText,
  detectOffTargetRole,
  runHardPreFilter,
  classifyJobType,
  isCountedFormal,
  normalizeMixConfig,
  computeMixTargets,
  preferredTypeAt,
  buildDeepSeekSystemPrompt,
  buildDeepSeekUserMessage,
  parseJudgeResponse
};
