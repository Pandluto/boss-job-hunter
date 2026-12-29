"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const { EventEmitter } = require("node:events");
const { BossHunterDB, todayLocalDate } = require("./db.js");
const { judgeJobsBatch, testAiConnection } = require("./deepseek.js");
const { detectAgyCli, DEFAULT_AGY_MODEL, DEFAULT_AGY_EFFORT } = require("./agy-cli.js");
const { buildBossSearchUrl } = require("./boss-codes.js");
const { appendHistory, summarizeHistory } = require("./history-log.js");
const { resolveDeepSeekKey, getSecretStatus } = require("./secrets.js");

function formatCostTag(cost, provider) {
  if (provider === "agy_cli" || cost?.billingMode === "agy_quota") {
    return `AGY 配额 (${cost?.promptTokens || 0} in / ${cost?.completionTokens || 0} out)`;
  }
  return `花费 ¥${(cost?.costRmb || 0).toFixed(4)}`;
}

function readJsonSafe(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}

function writeJsonSafe(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n", "utf8");
}

class PipelineRunner extends EventEmitter {
  constructor({ rootDir, dataDir, dbPath } = {}) {
    super();
    this.rootDir = path.resolve(rootDir || path.join(__dirname, ".."));
    this.dataDir = path.resolve(dataDir || path.join(this.rootDir, "data"));
    this.flowDir = path.join(this.dataDir, "flow");
    this.dbPath = path.resolve(dbPath || path.join(this.dataDir, "boss_hunter.sqlite"));
    this.activeChild = null;
    this.state = {
      busy: false,
      task: "",
      stage: "idle",
      startedAt: null,
      logs: [],
      lastError: ""
    };
  }

  log(level, text) {
    const line = { ts: new Date().toISOString(), level, text: String(text || "") };
    this.state.logs.push(line);
    if (this.state.logs.length > 300) this.state.logs.shift();
    this.emit("event", { type: "log", ...line });
  }

  setStage(stage, task = this.state.task) {
    this.state.stage = stage;
    this.state.task = task;
    this.emit("event", { type: "status", busy: this.state.busy, task: this.state.task, stage });
  }

  getStatus() {
    return {
      busy: this.state.busy,
      task: this.state.task,
      stage: this.state.stage,
      startedAt: this.state.startedAt,
      lastError: this.state.lastError,
      logs: this.state.logs.slice(-120)
    };
  }

  stopActive() {
    if (this.activeChild) {
      try { this.activeChild.kill(); } catch { /* ignore */ }
      this.activeChild = null;
      this.log("warn", "已发送停止信号给当前自动化任务。");
      return { ok: true, stopped: true };
    }
    return { ok: true, stopped: false, message: "当前没有运行中的子进程。" };
  }

  spawnProcess(cmd, args, { envExtra = {}, timeoutMs = 600000 } = {}) {
    return new Promise((resolve, reject) => {
      const child = spawn(cmd, args, {
        cwd: this.rootDir,
        env: {
          ...process.env,
          BOSS_HUNTER_DB: this.dbPath,
          BOSS_HUNTER_FLOW_DIR: this.flowDir,
          ...envExtra
        },
        windowsHide: true,
        shell: false
      });
      this.activeChild = child;
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* ignore */ }
        reject(new Error(`执行超时（>${Math.round(timeoutMs / 1000)}s）：${cmd}`));
      }, timeoutMs);

      child.stdout.on("data", (chunk) => {
        const s = chunk.toString("utf8");
        stdout += s;
        for (const l of s.split(/\r?\n/)) {
          const t = l.trim();
          if (t && !t.startsWith("{") && !t.startsWith("}") && !t.startsWith('"')) {
            this.log("info", t);
          }
        }
      });
      child.stderr.on("data", (chunk) => {
        const s = chunk.toString("utf8");
        stderr += s;
        for (const l of s.split(/\r?\n/)) {
          const t = l.trim();
          if (t) this.log("warn", t);
        }
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        if (this.activeChild === child) this.activeChild = null;
        reject(err);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (this.activeChild === child) this.activeChild = null;
        resolve({ code, stdout, stderr });
      });
    });
  }

  async runEgoScript(relScriptPath) {
    const absScript = path.join(this.rootDir, relScriptPath);
    const fileUrl = pathToFileURL(absScript).href;
    const expr = `await import('${fileUrl}')`;
    const res = await this.spawnProcess("ego-browser", ["nodejs", "-e", expr]);
    if (res.code !== 0) {
      throw new Error(`ego-browser 执行 ${relScriptPath} 失败 (exit=${res.code}): ${(res.stderr || res.stdout).slice(-400)}`);
    }
    return res;
  }

  async runNodeScript(relScriptPath, args = []) {
    const absScript = path.join(this.rootDir, relScriptPath);
    const res = await this.spawnProcess(process.execPath, [absScript, ...args]);
    if (res.code !== 0) {
      throw new Error(`Node 执行 ${relScriptPath} 失败 (exit=${res.code}): ${(res.stderr || res.stdout).slice(-400)}`);
    }
    return res;
  }

  async checkEnvironment() {
    let egoAvailable = false;
    let egoVersion = "";
    try {
      const r = await this.spawnProcess("ego-browser", ["--version"], { timeoutMs: 6000 });
      egoAvailable = r.code === 0;
      egoVersion = (r.stdout || r.stderr).trim().split(/\r?\n/)[0] || "";
    } catch {
      egoAvailable = false;
    }

    const db = new BossHunterDB(this.dbPath);
    try {
      const stats = db.getStats(todayLocalDate());
      const config = db.getConfig();
      const agy = await detectAgyCli({ agyBin: config.agyBin || "", includeDetails: false });
      return {
        ok: true,
        nodeVersion: process.version,
        egoAvailable,
        egoVersion,
        agyAvailable: agy.available,
        agyVersion: agy.version,
        agyBin: agy.bin,
        judgeMode: config.judgeMode || "auto",
        agyModel: config.agyModel || DEFAULT_AGY_MODEL,
        agyEffort: config.agyEffort || DEFAULT_AGY_EFFORT,
        secret: getSecretStatus(this.dataDir),
        profileConfigured: config.profileConfigured,
        stats,
        history: summarizeHistory(this.dataDir, todayLocalDate())
      };
    } finally {
      db.close();
    }
  }

  getCurrentReviewBatch() {
    const sheet = readJsonSafe(path.join(this.flowDir, "review-sheet.json"), null);
    const page = readJsonSafe(path.join(this.flowDir, "page.json"), null);
    const applyLog = readJsonSafe(path.join(this.flowDir, "apply-log.json"), null);
    const shotPath = path.join(this.flowDir, "search-page-top.png");
    const db = new BossHunterDB(this.dbPath);
    try {
      // Refresh status of each job in the current batch from SQLite so UI always reflects latest DB truth
      const jobs = (sheet?.jobs || []).map((j) => {
        const live = db.getJob(j.job_key);
        return {
          ...j,
          status: live?.status || "shortlisted",
          llm_score: live?.llm_score ?? j.llm_score,
          llm_track: live?.llm_track || j.llm_track,
          llm_reason: live?.llm_reason || j.llm_reason,
          jd_quote: live?.jd_quote || j.jd_quote,
          resume_quote: live?.resume_quote || j.resume_quote,
          quote_verified: live ? Boolean(live.quote_verified) : Boolean(j.quote_verified),
          custom_greeting: live?.custom_greeting || j.custom_greeting,
          greeting_warning: live?.greeting_warning || j.greeting_warning
        };
      });
      return {
        hasBatch: Boolean(sheet && jobs.length > 0),
        generatedAt: sheet?.generatedAt || "",
        filterReceipt: sheet?.filterReceipt || page?.filterReceipt || null,
        hasScreenshot: fs.existsSync(shotPath),
        expectedKeys: sheet?.expectedKeys || [],
        jobs,
        lastApplyStop: applyLog?.stop || null
      };
    } finally {
      db.close();
    }
  }

  /**
   * 一键全自动：抓整页 → 规则预筛 → 无状态 DeepSeek 初筛 → 礼貌展开完整 JD → 单次无状态 DeepSeek 完整 JD 终审 → 生成勾选列表
   * 全程 0 聊天上下文雪球，单页成本约 ¥0.05 ~ ¥0.08！
   */
  async runCollectAndReview(params = {}) {
    if (this.state.busy) throw new Error("已有任务在运行中，请等待完成或先点击停止。");
    this.state.busy = true;
    this.state.startedAt = new Date().toISOString();
    this.state.lastError = "";
    this.state.logs = [];
    this.setStage("starting", "collect");

    const { key: apiKey } = resolveDeepSeekKey(this.dataDir);
    let judgeMode = "auto";
    let agyBin = "";
    let agyModel = DEFAULT_AGY_MODEL;
    let agyEffort = DEFAULT_AGY_EFFORT;

    const dbCheck = new BossHunterDB(this.dbPath);
    try {
      const cfg = dbCheck.getConfig();
      judgeMode = String(cfg.judgeMode || "auto").trim();
      agyBin = String(cfg.agyBin || "").trim();
      agyModel = String(cfg.agyModel || DEFAULT_AGY_MODEL).trim();
      agyEffort = String(cfg.agyEffort || DEFAULT_AGY_EFFORT).trim();
      if (!cfg.profileConfigured) {
        throw new Error("尚未配置求职画像。请先在「2. 求职画像与 JD 规则」载入模板或填写你的简历摘要与目标岗位并保存。");
      }
    } catch (err) {
      this.state.busy = false;
      this.setStage("error", "collect");
      throw err;
    } finally {
      dbCheck.close();
    }

    if (judgeMode === "deepseek_api" && !apiKey) {
      this.state.busy = false;
      this.setStage("error", "collect");
      throw new Error("当前为 deepseek_api 模式，但未配置 DeepSeek API Key。请在「设置」保存一次（或切到 agy_cli / auto 模式）。");
    }
    if (judgeMode === "agy_cli") {
      const agy = await detectAgyCli({ agyBin, includeDetails: false });
      if (!agy.available) {
        this.state.busy = false;
        this.setStage("error", "collect");
        throw new Error(agy.error || "当前为 agy_cli 模式，但未检测到可用的本机 agy CLI。");
      }
    }
    if (judgeMode === "auto" && !apiKey) {
      const agy = await detectAgyCli({ agyBin, includeDetails: false });
      if (!agy.available) {
        this.state.busy = false;
        this.setStage("error", "collect");
        throw new Error("尚未配置 AI 判单引擎：请填入 DeepSeek API Key（推荐，单页约 ¥0.07），或安装并登录本机 agy CLI。");
      }
    }

    try {
      const city = String(params.city || "全国").trim();
      const query = String(params.query || "").trim();
      const experience = String(params.experience || "").trim();
      const salary = String(params.salary || "").trim();
      const degree = String(params.degree || "").trim();
      const targetCards = Math.max(15, Math.min(60, Number(params.targetCards) || 25));
      const expandFullJd = params.expandFullJd !== false;
      const fullJdRejudge = params.fullJdRejudge !== false;

      const url = params.customUrl && String(params.customUrl).trim().startsWith("https://www.zhipin.com/")
        ? String(params.customUrl).trim()
        : buildBossSearchUrl({ city, query, experience, salary, degree });
      const queryTag = `${city}-${query || "综合"}${experience ? `-${experience}` : ""}`;

      writeJsonSafe(path.join(this.flowDir, "search-request.json"), {
        url,
        city: city === "全国" ? "" : city,
        queryTag,
        targetCards,
        dbPath: this.dbPath
      });

      // 1) 抓取整页
      this.setStage("searching");
      this.log("info", `1/4 正在通过 ego-browser 抓取搜索页：${city} · ${query || "全部"}（目标 ${targetCards} 张卡片）...`);
      await this.runEgoScript("scripts/automation/search.mjs");
      const searchRes = readJsonSafe(path.join(this.flowDir, "search-result.json"), {});
      if (searchRes?.stopped) {
        appendHistory(this.dataDir, { type: "gate", stage: "search", kind: searchRes.gate?.kind || searchRes.stopReason, detail: searchRes.gate?.detail || "" });
        throw new Error(`抓取阶段触发安全暂停：${searchRes.gate?.detail || searchRes.stopReason}。请先在弹出的浏览器窗口人工处理后再试。`);
      }
      appendHistory(this.dataDir, {
        type: "search",
        city,
        query,
        url,
        totalCards: Number(searchRes.total || 0),
        inserted: Number(searchRes.insertedCount || 0),
        preFiltered: Number(searchRes.preFilteredCount || 0),
        duplicates: Number(searchRes.duplicateCount || 0),
        filterReceipt: searchRes.filterReceipt || null
      });
      this.log("ok", `抓取完成：共 ${searchRes.total || 0} 张卡，新入库 ${searchRes.insertedCount || 0}，规则预筛排除 ${searchRes.preFilteredCount || 0}，重复去重 ${searchRes.duplicateCount || 0}`);

      // 2) 无状态卡片初筛（DeepSeek-flash）
      this.setStage("judging_cards");
      const db = new BossHunterDB(this.dbPath);
      try {
        const cfg = db.getConfig();
        let loops = 0;
        while (loops < 4) {
          const pending = db.getPendingForJudge(25);
          if (!pending.length) break;
          loops += 1;
          this.log("info", `2/4 无状态 AI 卡片初筛（第 ${loops} 批，${pending.length} 条，模式 ${judgeMode}）...`);
          const out = await judgeJobsBatch(pending, {
            profile: cfg,
            deepseekModel: cfg.deepseekModel,
            judgeMode,
            agyModel,
            agyEffort,
            agyBin,
            deepseekApiKey: apiKey,
            stage: "cards",
            maxJdChars: 900,
            sandboxBaseDir: this.dataDir,
            db,
            onSpawn: (child) => { this.activeChild = child; }
          });
          this.activeChild = null;
          const saved = db.saveJudgeResults(out.results, `${out.provider}:${out.model}`);
          appendHistory(this.dataDir, {
            type: "judge",
            provider: out.provider,
            stage: "cards",
            model: out.model,
            count: out.results.length,
            passed: saved.passed,
            skipped: saved.skipped,
            costRmb: out.cost?.costRmb || 0,
            promptTokens: out.cost?.promptTokens || 0,
            completionTokens: out.cost?.completionTokens || 0
          });
          this.log("ok", `卡片初筛完成 [${out.provider}]：通过 ${saved.passed} 条，淘汰 ${saved.skipped} 条，${formatCostTag(out.cost, out.provider)}`);
        }
      } finally {
        db.close();
      }

      // 3) 展开当前页通过初筛岗位的完整 JD
      await this.runNodeScript("scripts/automation/review-batch.mjs", ["prepare"]);
      const revReq = readJsonSafe(path.join(this.flowDir, "review-request.json"), { wanted: [] });
      if (!revReq?.wanted?.length) {
        this.log("warn", "本页没有通过初筛的候选岗位，可以更换关键词/筛选条件再试。");
        this.setStage("done");
        return { ok: true, batch: this.getCurrentReviewBatch() };
      }

      if (expandFullJd) {
        this.setStage("inspecting_jds");
        this.log("info", `3/4 正在礼貌展开本页 ${revReq.wanted.length} 条候选的完整 JD（随机停顿 1.8~3.6 秒防风控）...`);
        await this.runEgoScript("scripts/automation/inspect-batch.mjs");
        const details = readJsonSafe(path.join(this.flowDir, "details.json"), []);
        appendHistory(this.dataDir, { type: "inspect", inspected: details.length });
        this.log("ok", `已展开 ${details.length} 条完整 JD 并回写本地 SQLite。`);

        // 4) 单次无状态完整 JD 终审（彻底替代主对话 AI 读 50KB 研判单！）
        if (fullJdRejudge && details.length > 0) {
          this.setStage("judging_full_jd");
          const db2 = new BossHunterDB(this.dbPath);
          try {
            const cfg = db2.getConfig();
            const fullJobs = details
              .filter((d) => d.matched && d.text)
              .map((d) => db2.getJob(d.job_key))
              .filter((j) => j && j.status === "shortlisted");

            // 每批最多 12 条完整 JD，无历史上下文包袱，几分钱搞定
            for (let i = 0; i < fullJobs.length; i += 12) {
              const chunk = fullJobs.slice(i, i + 12);
              this.log("info", `4/4 无状态 AI 完整 JD 终审（${chunk.length} 条，自动剔除隐藏社招/错届/雷区）...`);
              const out = await judgeJobsBatch(chunk, {
                profile: cfg,
                deepseekModel: cfg.deepseekModel,
                judgeMode,
                agyModel,
                agyEffort,
                agyBin,
                deepseekApiKey: apiKey,
                stage: "full_jd",
                maxJdChars: 2200,
                sandboxBaseDir: this.dataDir,
                db: db2,
                onSpawn: (child) => { this.activeChild = child; }
              });
              this.activeChild = null;
              const saved = db2.saveFullJdJudgeResults(out.results, `${out.provider}:${out.model}:full_jd`);
              appendHistory(this.dataDir, {
                type: "judge",
                provider: out.provider,
                stage: "full_jd",
                model: out.model,
                count: out.results.length,
                passed: saved.passed,
                skipped: saved.skipped,
                costRmb: out.cost?.costRmb || 0,
                promptTokens: out.cost?.promptTokens || 0,
                completionTokens: out.cost?.completionTokens || 0
              });
              this.log("ok", `完整 JD 终审完成 [${out.provider}]：保留 ${saved.passed} 条高匹配，剔除 ${saved.skipped} 条隐藏雷区，${formatCostTag(out.cost, out.provider)}`);
            }
          } finally {
            db2.close();
          }
        }
      }

      // 生成最新 review-sheet.json 供前端勾选
      await this.runNodeScript("scripts/automation/review-batch.mjs", ["prepare"]);
      const postPrep = readJsonSafe(path.join(this.flowDir, "review-request.json"), { wanted: [] });
      if (postPrep?.wanted?.length) {
        await this.runNodeScript("scripts/automation/review-batch.mjs", ["sheet"]);
      } else {
        writeJsonSafe(path.join(this.flowDir, "review-sheet.json"), { generatedAt: new Date().toISOString(), expectedKeys: [], jobs: [] });
      }

      this.setStage("done");
      this.log("ok", "全部筛选完成！请在下方勾选确认要投递的岗位，点击「开始自动投递」。");
      return { ok: true, batch: this.getCurrentReviewBatch() };
    } catch (err) {
      this.state.lastError = String(err?.message || err);
      this.log("error", this.state.lastError);
      this.setStage("error");
      throw err;
    } finally {
      this.state.busy = false;
      this.emit("event", { type: "status", busy: false, task: this.state.task, stage: this.state.stage });
    }
  }

  /**
   * 对用户在网页勾选的岗位执行随机延时自动投递（纯 Node，0 LLM 费用）。
   */
  async runApplySelected({ approvedKeys = [], maxApply = 10, waitBeforeFirst = false } = {}) {
    if (this.state.busy) throw new Error("已有任务在运行中，请等待完成或先点击停止。");
    const sheet = readJsonSafe(path.join(this.flowDir, "review-sheet.json"), null);
    const expectedKeys = Array.isArray(sheet?.expectedKeys) ? sheet.expectedKeys : [];
    if (!expectedKeys.length) throw new Error("当前没有待审定的批次，请先点击「一键抓取并筛选」。");

    const approvedSet = new Set(approvedKeys.map((k) => String(k || "").trim()).filter(Boolean));
    const decisions = expectedKeys.map((k) => ({
      job_key: k,
      decision: approvedSet.has(k) ? "approve" : "reject",
      reason: approvedSet.has(k) ? "网页勾选确认投递" : "网页取消勾选跳过"
    }));
    writeJsonSafe(path.join(this.flowDir, "decisions.json"), {
      maxApply: Math.max(1, Number(maxApply) || approvedSet.size || 1),
      waitBeforeFirst: Boolean(waitBeforeFirst),
      decisions
    });

    this.state.busy = true;
    this.state.startedAt = new Date().toISOString();
    this.state.lastError = "";
    this.setStage("applying", "apply");
    this.log("info", `开始自动投递（已勾选 ${approvedSet.size} 条，本轮最多投 ${maxApply} 条，内置随机延时与验证码自动熔断）...`);

    try {
      await this.runEgoScript("scripts/automation/apply-batch.mjs");
      const applyLog = readJsonSafe(path.join(this.flowDir, "apply-log.json"), {});
      const applied = (applyLog.outcomes || []).filter((o) => o.status === "applied").length;
      const skipped = (applyLog.outcomes || []).filter((o) => o.status === "skipped").length;
      const uncertain = (applyLog.outcomes || []).filter((o) => o.status === "uncertain").length;
      const stopReason = applyLog.stop?.stopReason || "";
      appendHistory(this.dataDir, {
        type: "apply",
        applied,
        rejected: (applyLog.rejected || []).length,
        skipped,
        uncertain,
        stopReason,
        todayApplied: applyLog.finalStats?.todayApplied || 0,
        dailyCap: applyLog.finalStats?.dailyCap || 0
      });
      if (/CAPTCHA|LOGIN|LIMIT|UNCERTAIN/.test(stopReason)) {
        appendHistory(this.dataDir, { type: "gate", stage: "apply", kind: stopReason, detail: applyLog.stop?.message || "" });
      }
      this.setStage("done");
      this.log("ok", `投递执行结束：成功 ${applied} 条，跳过 ${skipped} 条，待核实 ${uncertain} 条（原因：${stopReason}）`);
      return { ok: true, applyLog, batch: this.getCurrentReviewBatch() };
    } catch (err) {
      this.state.lastError = String(err?.message || err);
      this.log("error", this.state.lastError);
      this.setStage("error");
      throw err;
    } finally {
      this.state.busy = false;
      this.emit("event", { type: "status", busy: false, task: this.state.task, stage: this.state.stage });
    }
  }

  async runFinishBrowser() {
    if (this.state.busy) throw new Error("请等待当前任务结束或先停止。");
    this.state.busy = true;
    this.setStage("finishing", "finish");
    try {
      await this.runEgoScript("scripts/automation/finish.mjs");
      this.log("ok", "已关闭自动化浏览器任务页（你的原有标签页不受影响）。");
      this.setStage("idle");
      return { ok: true };
    } finally {
      this.state.busy = false;
      this.emit("event", { type: "status", busy: false, task: "", stage: "idle" });
    }
  }

  async testAiConnection() {
    const { key } = resolveDeepSeekKey(this.dataDir);
    const db = new BossHunterDB(this.dbPath);
    try {
      const cfg = db.getConfig();
      return await testAiConnection({
        judgeMode: cfg.judgeMode || "auto",
        agyModel: cfg.agyModel || DEFAULT_AGY_MODEL,
        agyEffort: cfg.agyEffort || DEFAULT_AGY_EFFORT,
        agyBin: cfg.agyBin || "",
        deepseekModel: cfg.deepseekModel,
        deepseekApiKey: key
      });
    } finally {
      db.close();
    }
  }
}

module.exports = {
  PipelineRunner
};
