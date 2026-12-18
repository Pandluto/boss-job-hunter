"use strict";

const path = require("node:path");
const { BossHunterDB, todayLocalDate } = require("./lib/db.js");
const { judgeJobsBatch, testDeepSeekConnection } = require("./lib/deepseek.js");
const { listProfileTemplates, getProfileTemplate } = require("./lib/templates.js");
const { CITY_CODES, EXPERIENCE_CODES, SALARY_CODES, DEGREE_CODES, JOB_TYPE_CODES, buildBossSearchUrl } = require("./lib/boss-codes.js");
const manifest = require("./manifest.json");

const TOOL_DESC = manifest.contributes.agentTools.find((t) => t.name === "boss_hunter");
const COMMAND_ID = "boss-hunter.openPanel";

let dbInstance = null;
let dbCurrentPath = "";

async function getSettingsSafe() {
  try {
    return (await pi.plugin.getSettings()) || {};
  } catch {
    return {};
  }
}

async function resolveDbPath(settings) {
  const custom = String(settings?.dbPath || "").trim();
  if (custom) return custom;
  try {
    const dataDir = await pi.plugin.getDataPath();
    if (dataDir) return path.join(dataDir, "boss_hunter.sqlite");
  } catch {
    // fallback to plugin local data dir
  }
  return path.join(__dirname, "data", "boss_hunter.sqlite");
}

async function getDb() {
  const settings = await getSettingsSafe();
  const targetPath = await resolveDbPath(settings);
  if (dbInstance && dbCurrentPath === targetPath) {
    return { db: dbInstance, settings };
  }
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
  }
  dbInstance = new BossHunterDB(targetPath);
  dbCurrentPath = targetPath;
  return { db: dbInstance, settings };
}

function buildConfigOverrides(settings) {
  const out = {};
  const mode = String(settings?.dailyCapMode || "").trim();
  if (mode === "fixed" || mode === "random") out.dailyCapMode = mode;
  if (mode === "fixed" && Number.isFinite(Number(settings?.dailyCap)) && Number(settings.dailyCap) > 0) {
    out.dailyCap = Math.max(1, Math.min(100, Math.round(Number(settings.dailyCap))));
  }
  if (Number.isFinite(Number(settings?.dailyCapMin)) && Number(settings.dailyCapMin) > 0) {
    out.dailyCapMin = Math.max(1, Math.min(100, Math.round(Number(settings.dailyCapMin))));
  }
  if (Number.isFinite(Number(settings?.dailyCapMax)) && Number(settings.dailyCapMax) > 0) {
    out.dailyCapMax = Math.max(1, Math.min(100, Math.round(Number(settings.dailyCapMax))));
  }
  if (Number.isFinite(Number(settings?.delayMinSec)) && Number(settings.delayMinSec) >= 3) {
    out.delayMinSec = Math.round(Number(settings.delayMinSec));
  }
  if (Number.isFinite(Number(settings?.delayMaxSec)) && Number(settings.delayMaxSec) >= 5) {
    out.delayMaxSec = Math.round(Number(settings.delayMaxSec));
  }
  if (settings?.deepseekModel) out.deepseekModel = String(settings.deepseekModel).trim();
  if (settings?.judgeMode) out.judgeMode = String(settings.judgeMode).trim();
  return out;
}

async function executeAction(args = {}) {
  const action = String(args?.action || "").trim();
  const { db, settings } = await getDb();
  const overrides = buildConfigOverrides(settings);

  switch (action) {
    case "stats":
      return { ok: true, action, ...db.getStats(todayLocalDate(), overrides) };

    case "get_config":
      return {
        ok: true,
        action,
        dbPath: db.dbPath,
        config: db.getConfig(overrides),
        todayPlan: db.getMixStatus(todayLocalDate(), overrides),
        cliPath: path.join(__dirname, "bin", "boss-cli.mjs")
      };

    case "set_config": {
      const patch = args?.config_patch && typeof args.config_patch === "object" ? args.config_patch : {};
      const updated = db.setConfig(patch);
      return { ok: true, action, config: updated };
    }

    case "list_templates":
      return {
        ok: true,
        action,
        templates: listProfileTemplates().map((t) => ({ id: t.id, name: t.name, description: t.description }))
      };

    case "apply_template": {
      const tpl = getProfileTemplate(args?.template_id);
      if (!tpl) {
        return { ok: false, action, error: `未找到模板: ${args?.template_id || ""}` };
      }
      const updated = db.setConfig({ ...tpl.profile, profileConfigured: Boolean(args?.config_patch?.candidateSummary) });
      return { ok: true, action, template: { id: tpl.id, name: tpl.name }, config: updated };
    }

    case "build_search_url": {
      const p = args?.search_params && typeof args.search_params === "object" ? args.search_params : {};
      const url = buildBossSearchUrl(p);
      return { ok: true, action, url, params: p };
    }

    case "ingest_page": {
      const jobs = Array.isArray(args?.jobs) ? args.jobs : [];
      if (!jobs.length) {
        return { ok: false, action, error: "ingest_page 需要非空 jobs 数组" };
      }
      const res = db.ingestPage(jobs, {
        city: args?.city || "",
        query_tag: args?.query_tag || ""
      });
      return { ...res, action, stats: db.getStats(todayLocalDate(), overrides) };
    }

    case "judge_batch": {
      const limit = Math.min(25, Math.max(1, Number(args?.limit) || 25));
      const pending = db.getPendingForJudge(limit, args?.city || "");
      if (!pending.length) {
        return {
          ok: true,
          action,
          judgedCount: 0,
          passed: 0,
          skipped: 0,
          message: "当前没有待判单（status=new）的岗位。",
          stats: db.getStats(todayLocalDate(), overrides)
        };
      }
      const cfg = db.getConfig(overrides);
      const judged = await judgeJobsBatch(pending, {
        profile: cfg,
        deepseekModel: cfg.deepseekModel,
        judgeMode: cfg.judgeMode,
        deepseekApiKey: settings?.deepseekApiKey || "",
        piModelKey: settings?.piModelKey || "",
        piApi: typeof pi !== "undefined" ? pi : null,
        db
      });
      const saved = db.saveJudgeResults(judged.results, `${judged.provider}:${judged.model}`);
      return {
        ok: true,
        action,
        provider: judged.provider,
        model: judged.model,
        cost: judged.cost || null,
        judgedCount: judged.results.length,
        passed: saved.passed,
        skipped: saved.skipped,
        results: judged.results,
        stats: db.getStats(todayLocalDate(), overrides)
      };
    }

    case "next_candidate":
      return {
        action,
        ...db.nextCandidate(
          {
            city: args?.city || "",
            query_tag: args?.query_tag || "",
            job_type: args?.job_type || "",
            allowedJobKeys: Array.isArray(args?.allowed_job_keys) ? args.allowed_job_keys : undefined
          },
          overrides
        )
      };

    case "record_result": {
      const status = String(args?.status || "").trim();
      if (!status) return { ok: false, action, error: "record_result 需要 status" };
      const res = db.recordResult({
        job_key: args?.job_key || "",
        status,
        reason: args?.reason || "",
        jd_text: args?.jd_text || "",
        boss_active: args?.boss_active || "",
        salary_text: args?.salary_text || ""
      });
      return { ...res, action };
    }

    case "list_jobs": {
      const rows = db.listJobs({
        status: args?.status || "",
        city: args?.city || "",
        job_type: args?.job_type || "",
        limit: args?.limit || 30
      });
      return { ok: true, action, count: rows.length, jobs: rows };
    }

    case "import_ledger": {
      const ledgerPath = String(args?.ledger_path || "").trim();
      if (!ledgerPath) return { ok: false, action, error: "请提供 ledger_path 绝对路径" };
      return { action, ...db.importLegacyLedger(ledgerPath) };
    }

    case "export_markdown":
      return { ok: true, action, markdown: db.exportMarkdown(todayLocalDate()) };

    case "reset_today_block":
      return { ok: true, action, stats: db.resetTodayBlock(todayLocalDate()) };

    default:
      return { ok: false, error: `未知 action: "${action}"` };
  }
}

const PANEL_CHANNELS = {
  "boss.state": async () => {
    const { db, settings } = await getDb();
    const overrides = buildConfigOverrides(settings);
    const stats = db.getStats(todayLocalDate(), overrides);
    const config = db.getConfig(overrides);
    const jobs = db.listJobs({ limit: 200 });
    return {
      ok: true,
      stats,
      config,
      templates: listProfileTemplates().map((t) => ({ id: t.id, name: t.name, description: t.description })),
      dictionaries: {
        cities: Object.keys(CITY_CODES),
        experiences: Object.keys(EXPERIENCE_CODES),
        salaries: Object.keys(SALARY_CODES),
        degrees: Object.keys(DEGREE_CODES),
        jobTypes: Object.keys(JOB_TYPE_CODES)
      },
      settings: {
        dailyCap: config.dailyCap,
        dailyCapMode: config.dailyCapMode,
        dailyCapMin: config.dailyCapMin,
        dailyCapMax: config.dailyCapMax,
        delayMinSec: config.delayMinSec,
        delayMaxSec: config.delayMaxSec,
        deepseekModel: config.deepseekModel,
        judgeMode: config.judgeMode,
        piModelKey: settings?.piModelKey || "",
        hasPluginApiKey: Boolean(String(settings?.deepseekApiKey || "").trim()),
        dbPath: db.dbPath
      },
      cliPath: path.join(__dirname, "bin", "boss-cli.mjs"),
      jobs
    };
  },

  "boss.saveProfile": async (payload = {}) => {
    const { db } = await getDb();
    const allowedKeys = [
      "profileConfigured", "profileName", "candidateStatus", "candidateCohort",
      "candidateEducation", "candidateYearsExp", "maxRequiredYearsExp", "candidateSummary",
      "citiesPriority", "tracks", "customJdMustHave", "customJdRejectKeywords",
      "customRiskKeywords", "companyPreference", "allowProxy", "enableDefaultRiskHints",
      "jobMode", "formalRatio", "internRatio", "fulltimeSalaryMinK", "fulltimeSalaryMaxK",
      "fulltimeLowerBoundHardMaxK", "internDailyMinYuan", "citySalaryOverrides",
      "minBossActivity", "greetingStyle", "searchPresets"
    ];
    const patch = {};
    for (const k of allowedKeys) {
      if (payload[k] !== undefined) patch[k] = payload[k];
    }
    db.setConfig(patch);
    return PANEL_CHANNELS["boss.state"]();
  },

  "boss.applyTemplate": async (payload = {}) => {
    const { db } = await getDb();
    const tpl = getProfileTemplate(payload.templateId);
    if (!tpl) return { ok: false, message: `未找到模板: ${payload.templateId}` };
    db.setConfig(tpl.profile);
    return PANEL_CHANNELS["boss.state"]();
  },

  "boss.buildSearchUrl": async (payload = {}) => {
    const url = buildBossSearchUrl(payload || {});
    return { ok: true, url };
  },

  "boss.saveSettings": async (payload = {}) => {
    const { db } = await getDb();
    const nextSettings = {};
    const nextConfig = {};
    if (payload.dailyCapMode === "fixed" || payload.dailyCapMode === "random") {
      nextSettings.dailyCapMode = payload.dailyCapMode;
      nextConfig.dailyCapMode = payload.dailyCapMode;
    }
    if (payload.dailyCapMin !== undefined) {
      const v = Math.max(1, Math.min(100, Math.round(Number(payload.dailyCapMin) || 40)));
      nextSettings.dailyCapMin = v;
      nextConfig.dailyCapMin = v;
    }
    if (payload.dailyCapMax !== undefined) {
      const v = Math.max(1, Math.min(100, Math.round(Number(payload.dailyCapMax) || 60)));
      nextSettings.dailyCapMax = v;
      nextConfig.dailyCapMax = v;
    }
    if (nextConfig.dailyCapMin !== undefined && nextConfig.dailyCapMax !== undefined && nextConfig.dailyCapMin > nextConfig.dailyCapMax) {
      const tmp = nextConfig.dailyCapMin;
      nextConfig.dailyCapMin = nextConfig.dailyCapMax;
      nextConfig.dailyCapMax = tmp;
      nextSettings.dailyCapMin = nextConfig.dailyCapMin;
      nextSettings.dailyCapMax = nextConfig.dailyCapMax;
    }
    if (payload.delayMinSec !== undefined) {
      const v = Math.max(5, Math.min(120, Math.round(Number(payload.delayMinSec) || 12)));
      nextSettings.delayMinSec = v;
      nextConfig.delayMinSec = v;
    }
    if (payload.delayMaxSec !== undefined) {
      const v = Math.max(8, Math.min(180, Math.round(Number(payload.delayMaxSec) || 24)));
      nextSettings.delayMaxSec = v;
      nextConfig.delayMaxSec = v;
    }
    if (typeof payload.deepseekModel === "string" && payload.deepseekModel.trim()) {
      nextSettings.deepseekModel = payload.deepseekModel.trim();
      nextConfig.deepseekModel = payload.deepseekModel.trim();
    }
    if (typeof payload.judgeMode === "string" && payload.judgeMode.trim()) {
      nextSettings.judgeMode = payload.judgeMode.trim();
      nextConfig.judgeMode = payload.judgeMode.trim();
    }
    if (typeof payload.piModelKey === "string") {
      nextSettings.piModelKey = payload.piModelKey.trim();
    }
    if (typeof payload.deepseekApiKey === "string" && payload.deepseekApiKey.trim()) {
      nextSettings.deepseekApiKey = payload.deepseekApiKey.trim();
    }
    if (payload.clearApiKey === true) {
      nextSettings.deepseekApiKey = "";
    }
    if (typeof payload.dbPath === "string") {
      nextSettings.dbPath = payload.dbPath.trim();
    }
    if (Object.keys(nextSettings).length) {
      await pi.plugin.setSettings(nextSettings);
    }
    if (Object.keys(nextConfig).length) {
      db.setConfig(nextConfig);
    }
    return PANEL_CHANNELS["boss.state"]();
  },

  "boss.testDeepSeek": async () => {
    const { settings } = await getDb();
    return testDeepSeekConnection({
      deepseekModel: settings?.deepseekModel || "deepseek-flash",
      deepseekApiKey: settings?.deepseekApiKey || "",
      piModelKey: settings?.piModelKey || "",
      piApi: typeof pi !== "undefined" ? pi : null
    });
  },
  "boss.judgeNow": async (payload = {}) => executeAction({ action: "judge_batch", limit: payload.limit || 25 }),
  "boss.resetBlock": async () => executeAction({ action: "reset_today_block" }),
  "boss.exportMarkdown": async () => executeAction({ action: "export_markdown" }),
  "boss.setJobStatus": async (payload = {}) => executeAction({
    action: "record_result",
    job_key: payload.job_key,
    status: payload.status,
    reason: payload.reason || "panel_manual_update"
  })
};

async function onPanelInvoke(channel, payload) {
  const fn = PANEL_CHANNELS[channel];
  if (!fn) {
    return { ok: false, code: "UNSUPPORTED", message: `unknown channel: ${channel}` };
  }
  try {
    return await fn(payload || {});
  } catch (err) {
    return { ok: false, code: err?.code || "BOSS_HUNTER_ERROR", message: String(err?.message || err) };
  }
}

async function onLoad() {
  await getDb();

  if (TOOL_DESC) {
    await pi.agent.registerTool({
      ...TOOL_DESC,
      execute: async (args) => {
        try {
          return await executeAction(args || {});
        } catch (err) {
          return { ok: false, error: String(err?.message || err) };
        }
      }
    });
  }

  try {
    await pi.commands.register({
      id: COMMAND_ID,
      title: "BOSS 岗位筛选助手：打开控制台",
      keywords: ["boss", "job", "hunter", "求职", "简历", "筛选"],
      category: "Boss Job Hunter",
      run: async () => {
        await pi.ui.openPanel();
      }
    });
  } catch (err) {
    console.error("[boss-job-hunter] command register failed:", err?.message || err);
  }
}

async function onUnload() {
  try {
    await pi.agent.unregisterTool?.("boss_hunter");
  } catch {
    // ignore
  }
  try {
    await pi.commands.unregister?.(COMMAND_ID);
  } catch {
    // ignore
  }
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
    dbCurrentPath = "";
  }
}

module.exports = {
  onLoad,
  onUnload,
  onPanelInvoke
};
