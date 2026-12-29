"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const {
  DEFAULT_PROFILE,
  normalizeProfile,
  detectOffTargetRole,
  runHardPreFilter,
  classifyJobType,
  normalizeMixConfig,
  computeMixTargets,
  preferredTypeAt,
  scrubPii
} = require("./rules.js");

function todayLocalDate() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function extractExternalJobId(url) {
  const s = String(url || "").trim();
  const m = s.match(/\/job_detail\/([A-Za-z0-9_~-]+)\.html/);
  return m ? m[1] : "";
}

function makeJobKey(job) {
  if (job.job_key && String(job.job_key).trim()) {
    return String(job.job_key).trim();
  }
  const id = extractExternalJobId(job.job_url);
  if (id) return `boss:${id}`;
  const company = String(job.company || "").trim().replace(/\s+/g, "").slice(0, 40);
  const title = String(job.title || "").trim().replace(/\s+/g, "").slice(0, 60);
  return `ct:${company}::${title}`;
}

function randInt(min, max) {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return Math.floor(Math.random() * (hi - lo + 1)) + lo;
}

function cryptoRandInt(min, max) {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return crypto.randomInt(lo, hi + 1);
}

class BossHunterDB {
  constructor(dbPath) {
    this.dbPath = path.resolve(dbPath);
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.initSchema();
  }

  initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        job_key TEXT PRIMARY KEY,
        job_url TEXT DEFAULT '',
        external_job_id TEXT DEFAULT '',
        city TEXT DEFAULT '',
        query_tag TEXT DEFAULT '',
        job_type TEXT DEFAULT '',
        company TEXT NOT NULL,
        title TEXT NOT NULL,
        salary_text TEXT DEFAULT '',
        experience_tag TEXT DEFAULT '',
        education_tag TEXT DEFAULT '',
        company_scale TEXT DEFAULT '',
        is_proxy INTEGER DEFAULT 0,
        boss_name TEXT DEFAULT '',
        boss_active TEXT DEFAULT '',
        jd_text TEXT DEFAULT '',
        page_index INTEGER DEFAULT -1,
        llm_model TEXT DEFAULT '',
        llm_decision TEXT DEFAULT '',
        llm_score INTEGER DEFAULT 0,
        llm_track TEXT DEFAULT '',
        llm_reason TEXT DEFAULT '',
        needs_salary_check INTEGER DEFAULT 0,
        jd_quote TEXT DEFAULT '',
        resume_quote TEXT DEFAULT '',
        quote_verified INTEGER DEFAULT 0,
        custom_greeting TEXT DEFAULT '',
        greeting_warning TEXT DEFAULT '',
        status TEXT NOT NULL DEFAULT 'new',
        result_note TEXT DEFAULT '',
        attempt_date TEXT DEFAULT '',
        applied_date TEXT DEFAULT '',
        applied_at TEXT DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_jobs_status_score ON jobs(status, llm_score DESC);
      CREATE INDEX IF NOT EXISTS idx_jobs_applied_date ON jobs(applied_date, status);
      CREATE INDEX IF NOT EXISTS idx_jobs_company_title ON jobs(company, title);

      CREATE TABLE IF NOT EXISTS daily_runs (
        run_date TEXT PRIMARY KEY,
        captcha_stopped INTEGER DEFAULT 0,
        limit_reached INTEGER DEFAULT 0,
        uncertain_streak INTEGER DEFAULT 0,
        last_event TEXT DEFAULT '',
        daily_cap INTEGER DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS kv_config (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS llm_usage (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_date TEXT NOT NULL,
        provider TEXT DEFAULT '',
        model TEXT DEFAULT '',
        prompt_tokens INTEGER DEFAULT 0,
        cache_hit_tokens INTEGER DEFAULT 0,
        completion_tokens INTEGER DEFAULT 0,
        is_peak INTEGER DEFAULT 0,
        cost_rmb REAL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_llm_usage_date ON llm_usage(run_date);
    `);

    this.migrateSchema();
  }

  migrateSchema() {
    const jobCols = new Set(this.db.prepare("PRAGMA table_info(jobs)").all().map((c) => c.name));
    const addJobCols = [
      ["job_type", "TEXT DEFAULT ''"],
      ["external_job_id", "TEXT DEFAULT ''"],
      ["jd_quote", "TEXT DEFAULT ''"],
      ["resume_quote", "TEXT DEFAULT ''"],
      ["quote_verified", "INTEGER DEFAULT 0"],
      ["greeting_warning", "TEXT DEFAULT ''"],
      ["attempt_date", "TEXT DEFAULT ''"]
    ];
    for (const [col, def] of addJobCols) {
      if (!jobCols.has(col)) {
        this.db.exec(`ALTER TABLE jobs ADD COLUMN ${col} ${def}`);
      }
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_jobs_type_status ON jobs(job_type, status, llm_score DESC)");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_jobs_attempt_date ON jobs(attempt_date, status)");

    const runCols = new Set(this.db.prepare("PRAGMA table_info(daily_runs)").all().map((c) => c.name));
    if (!runCols.has("daily_cap")) {
      this.db.exec("ALTER TABLE daily_runs ADD COLUMN daily_cap INTEGER DEFAULT 0");
    }
    if (!runCols.has("uncertain_streak")) {
      this.db.exec("ALTER TABLE daily_runs ADD COLUMN uncertain_streak INTEGER DEFAULT 0");
    }
  }

  close() {
    this.db.close();
  }

  getConfig(overrides = {}) {
    const row = this.db.prepare("SELECT v FROM kv_config WHERE k = 'profile'").get();
    let stored = {};
    if (row && row.v) {
      try {
        stored = JSON.parse(row.v);
      } catch {
        stored = {};
      }
    }
    const merged = normalizeProfile({ ...DEFAULT_PROFILE, ...stored, ...overrides });
    const mix = normalizeMixConfig(merged);
    merged.formalRatio = mix.formalRatio;
    merged.internRatio = mix.internRatio;
    merged.mixRatio = mix.ratioText;
    if (!merged.mixStrategy) merged.mixStrategy = mix.label;
    return merged;
  }

  setConfig(patch) {
    const current = this.getConfig();
    const next = normalizeProfile({ ...current, ...(patch || {}) });
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO kv_config (k, v, updated_at)
      VALUES ('profile', ?, ?)
      ON CONFLICT(k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at
    `).run(JSON.stringify(next), now);
    return this.getConfig();
  }

  ensureDailyRun(dateStr = todayLocalDate()) {
    const existing = this.db.prepare("SELECT * FROM daily_runs WHERE run_date = ?").get(dateStr);
    if (existing) return existing;
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO daily_runs (run_date, captcha_stopped, limit_reached, uncertain_streak, last_event, daily_cap, updated_at)
      VALUES (?, 0, 0, 0, 'init', 0, ?)
    `).run(dateStr, now);
    return this.db.prepare("SELECT * FROM daily_runs WHERE run_date = ?").get(dateStr);
  }

  getDailyCapInfo(dateStr = todayLocalDate(), configOverrides = {}) {
    const cfg = this.getConfig(configOverrides);
    const mode = cfg.dailyCapMode === "fixed" ? "fixed" : "random";
    let capMin = Math.max(1, Math.min(100, Math.round(Number(cfg.dailyCapMin) || 40)));
    let capMax = Math.max(1, Math.min(100, Math.round(Number(cfg.dailyCapMax) || 60)));
    if (capMin > capMax) [capMin, capMax] = [capMax, capMin];

    if (mode === "fixed") {
      const cap = Math.max(1, Math.min(100, Math.round(Number(cfg.dailyCap) || 50)));
      return { cap, mode, min: cap, max: cap, source: "fixed_config" };
    }

    const run = this.ensureDailyRun(dateStr);
    const existingCap = Number(run.daily_cap || 0);
    if (existingCap > 0) {
      return { cap: existingCap, mode, min: capMin, max: capMax, source: "persisted" };
    }

    const drawn = cryptoRandInt(capMin, capMax);
    const now = new Date().toISOString();
    this.db.prepare("UPDATE daily_runs SET daily_cap = ?, updated_at = ? WHERE run_date = ?").run(drawn, now, dateStr);
    return { cap: drawn, mode, min: capMin, max: capMax, source: "drawn_today" };
  }

  getAppliedCountsByType(dateStr = todayLocalDate()) {
    const rows = this.db.prepare(`
      SELECT COALESCE(NULLIF(job_type, ''), 'unknown') AS jt, COUNT(*) AS cnt
      FROM jobs
      WHERE status = 'applied' AND applied_date = ?
      GROUP BY jt
    `).all(dateStr);
    const applied = { formal: 0, intern: 0, unknown: 0, total: 0 };
    for (const r of rows) {
      const n = Number(r.cnt || 0);
      if (r.jt === "intern") applied.intern += n;
      else if (r.jt === "formal") applied.formal += n;
      else {
        applied.unknown += n;
        applied.formal += n;
      }
      applied.total += n;
    }

    const resRows = this.db.prepare(`
      SELECT COALESCE(NULLIF(job_type, ''), 'unknown') AS jt, COUNT(*) AS cnt
      FROM jobs
      WHERE status IN ('applying', 'uncertain') AND attempt_date = ?
      GROUP BY jt
    `).all(dateStr);
    const reserved = { formal: 0, intern: 0, total: 0 };
    for (const r of resRows) {
      const n = Number(r.cnt || 0);
      if (r.jt === "intern") reserved.intern += n;
      else reserved.formal += n;
      reserved.total += n;
    }
    return { applied, reserved };
  }

  getMixStatus(dateStr = todayLocalDate(), configOverrides = {}) {
    const cfg = this.getConfig(configOverrides);
    const capInfo = this.getDailyCapInfo(dateStr, configOverrides);
    const mix = normalizeMixConfig(cfg);
    const targets = computeMixTargets(capInfo.cap, cfg);
    const { applied, reserved } = this.getAppliedCountsByType(dateStr);
    const effectiveTotal = applied.total + reserved.total;
    const effectiveFormal = applied.formal + reserved.formal;
    const effectiveIntern = applied.intern + reserved.intern;
    const overallRemaining = Math.max(0, capInfo.cap - effectiveTotal);
    const remaining = {
      formal: Math.min(overallRemaining, Math.max(0, targets.formal - effectiveFormal)),
      intern: Math.min(overallRemaining, Math.max(0, targets.intern - effectiveIntern)),
      overall: overallRemaining
    };
    let preferredType = null;
    if (overallRemaining > 0) {
      const ideal = preferredTypeAt(effectiveTotal, cfg);
      if (ideal === "formal" && remaining.formal > 0) preferredType = "formal";
      else if (ideal === "intern" && remaining.intern > 0) preferredType = "intern";
      else if (remaining.formal > 0) preferredType = "formal";
      else if (remaining.intern > 0) preferredType = "intern";
    }
    return {
      date: dateStr,
      jobMode: mix.jobMode,
      dailyCap: capInfo.cap,
      dailyCapMode: capInfo.mode,
      dailyCapMin: capInfo.min,
      dailyCapMax: capInfo.max,
      dailyCapSource: capInfo.source,
      mixRatio: mix.ratioText,
      mixLabel: mix.label,
      targets,
      applied,
      reserved,
      remaining,
      preferredType
    };
  }

  recordLlmUsage({ provider = "", model = "", promptTokens = 0, cacheHitTokens = 0, completionTokens = 0, isPeak = false, costRmb = 0 } = {}, dateStr = todayLocalDate()) {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO llm_usage (run_date, provider, model, prompt_tokens, cache_hit_tokens, completion_tokens, is_peak, cost_rmb, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      dateStr,
      String(provider || ""),
      String(model || ""),
      Math.max(0, Math.round(Number(promptTokens) || 0)),
      Math.max(0, Math.round(Number(cacheHitTokens) || 0)),
      Math.max(0, Math.round(Number(completionTokens) || 0)),
      isPeak ? 1 : 0,
      Number(costRmb) || 0,
      now
    );
  }

  getTodayLlmCost(dateStr = todayLocalDate()) {
    const r = this.db.prepare(`
      SELECT COUNT(*) AS calls,
             COALESCE(SUM(prompt_tokens), 0) AS promptTokens,
             COALESCE(SUM(cache_hit_tokens), 0) AS cacheHitTokens,
             COALESCE(SUM(completion_tokens), 0) AS completionTokens,
             COALESCE(SUM(cost_rmb), 0) AS costRmb
      FROM llm_usage WHERE run_date = ?
    `).get(dateStr);
    return {
      calls: Number(r?.calls || 0),
      promptTokens: Number(r?.promptTokens || 0),
      cacheHitTokens: Number(r?.cacheHitTokens || 0),
      completionTokens: Number(r?.completionTokens || 0),
      costRmb: Math.round(Number(r?.costRmb || 0) * 1e6) / 1e6
    };
  }

  resetTodayBlock(dateStr = todayLocalDate()) {
    this.ensureDailyRun(dateStr);
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE daily_runs
      SET captcha_stopped = 0, limit_reached = 0, uncertain_streak = 0, last_event = 'manual_reset', updated_at = ?
      WHERE run_date = ?
    `).run(now, dateStr);
    return this.getStats(dateStr);
  }

  getJob(jobKey) {
    return this.db.prepare("SELECT * FROM jobs WHERE job_key = ?").get(String(jobKey || "").trim()) || null;
  }

  findExistingByCompanyTitle(company, title) {
    const c = String(company || "").trim();
    const t = String(title || "").trim();
    if (!c || !t) return null;
    return this.db.prepare("SELECT job_key, status, applied_date FROM jobs WHERE company = ? AND title = ? LIMIT 1").get(c, t);
  }

  ingestPage(jobs, defaults = {}) {
    const profile = this.getConfig();
    const now = new Date().toISOString();
    const inserted = [];
    const preFiltered = [];
    const duplicates = [];

    const insertStmt = this.db.prepare(`
      INSERT INTO jobs (
        job_key, job_url, external_job_id, city, query_tag, job_type, company, title,
        salary_text, experience_tag, education_tag, company_scale, is_proxy,
        boss_name, boss_active, jd_text, page_index,
        status, llm_reason, result_note, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const updateJdStmt = this.db.prepare(`
      UPDATE jobs
      SET jd_text = CASE WHEN length(?) > length(jd_text) THEN ? ELSE jd_text END,
          salary_text = CASE WHEN ? != '' AND NOT (? GLOB '*[\uE000-\uF8FF]*') THEN ? ELSE salary_text END,
          boss_active = CASE WHEN ? != '' THEN ? ELSE boss_active END,
          job_type = CASE WHEN ? != '' THEN ? ELSE job_type END,
          external_job_id = CASE WHEN external_job_id = '' AND ? != '' THEN ? ELSE external_job_id END,
          page_index = CASE WHEN ? >= 0 THEN ? ELSE page_index END,
          updated_at = ?
      WHERE job_key = ?
    `);

    for (const raw of jobs || []) {
      const job = {
        ...raw,
        city: raw.city || defaults.city || "",
        query_tag: raw.query_tag || defaults.query_tag || ""
      };
      const key = makeJobKey(job);
      const extId = String(job.external_job_id || extractExternalJobId(job.job_url) || "");
      const jobType = classifyJobType(job);
      job.job_type = jobType;
      const byKey = this.db.prepare("SELECT job_key, status, applied_date FROM jobs WHERE job_key = ?").get(key);
      const byCt = byKey || this.findExistingByCompanyTitle(job.company, job.title);

      if (byCt) {
        const cleanJd = scrubPii(String(job.jd_text || ""));
        const sal = String(job.salary_text || "");
        updateJdStmt.run(
          cleanJd, cleanJd,
          sal, sal, sal,
          String(job.boss_active || ""), String(job.boss_active || ""),
          jobType, jobType,
          extId, extId,
          typeof job.page_index === "number" ? job.page_index : -1,
          typeof job.page_index === "number" ? job.page_index : -1,
          now,
          byCt.job_key
        );
        duplicates.push({ job_key: byCt.job_key, company: job.company, title: job.title, existing_status: byCt.status });
        continue;
      }

      const pre = runHardPreFilter(job, profile);
      const maxPerCompany = Number(profile.maxPerCompany ?? 2);
      const companyApplied = (pre.ok && maxPerCompany > 0) ? this.getCompanyAppliedCount(job.company) : 0;
      const capHit = pre.ok && maxPerCompany > 0 && companyApplied >= maxPerCompany;
      const status = (pre.ok && !capHit) ? "new" : "skipped";
      const reason = capHit
        ? `预筛排除：同公司已投达上限(${companyApplied}/${maxPerCompany})，不重复投递`
        : pre.ok ? "" : `预筛排除：${pre.reason}`;

      insertStmt.run(
        key,
        String(job.job_url || ""),
        extId,
        String(job.city || ""),
        String(job.query_tag || ""),
        jobType,
        String(job.company || ""),
        String(job.title || ""),
        String(job.salary_text || ""),
        String(job.experience_tag || ""),
        String(job.education_tag || ""),
        String(job.company_scale || ""),
        job.is_proxy ? 1 : 0,
        String(job.boss_name || ""),
        String(job.boss_active || ""),
        scrubPii(String(job.jd_text || "")),
        typeof job.page_index === "number" ? job.page_index : -1,
        status,
        reason,
        reason,
        now,
        now
      );

      if (pre.ok && !capHit) {
        inserted.push({ job_key: key, company: job.company, title: job.title, city: job.city, job_type: jobType });
      } else {
        preFiltered.push({ job_key: key, company: job.company, title: job.title, reason: capHit ? `同公司已投达上限(${companyApplied}/${maxPerCompany})` : pre.reason, job_type: jobType });
      }
    }

    return {
      ok: true,
      insertedCount: inserted.length,
      preFilteredCount: preFiltered.length,
      duplicateCount: duplicates.length,
      inserted,
      preFiltered,
      duplicates
    };
  }

  getPendingForJudge(limit = 25, city = "") {
    if (city) {
      return this.db.prepare(`
        SELECT * FROM jobs WHERE status = 'new' AND city LIKE ? ORDER BY created_at ASC LIMIT ?
      `).all(`%${city}%`, limit);
    }
    return this.db.prepare(`
      SELECT * FROM jobs WHERE status = 'new' ORDER BY created_at ASC LIMIT ?
    `).all(limit);
  }

  saveJudgeResults(results, modelName) {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      UPDATE jobs
      SET llm_model = ?,
          llm_decision = ?,
          llm_score = ?,
          llm_track = ?,
          llm_reason = ?,
          needs_salary_check = ?,
          jd_quote = ?,
          resume_quote = ?,
          quote_verified = ?,
          custom_greeting = ?,
          greeting_warning = ?,
          status = CASE WHEN status = 'new' THEN ? ELSE status END,
          updated_at = ?
      WHERE job_key = ?
    `);

    let passed = 0;
    let skipped = 0;
    for (const r of results) {
      const nextStatus = r.decision === "pass" ? "shortlisted" : "skipped";
      stmt.run(
        String(modelName || ""),
        r.decision,
        r.score,
        r.track,
        r.reason,
        r.needs_salary_check ? 1 : 0,
        String(r.jd_quote || ""),
        String(r.resume_quote || ""),
        r.quote_verified ? 1 : 0,
        String(r.custom_greeting || ""),
        String(r.greeting_warning || ""),
        nextStatus,
        now,
        r.job_key
      );
      if (r.decision === "pass") passed += 1;
      else skipped += 1;
    }
    return { passed, skipped };
  }

  /**
   * 完整 JD 终审写回：允许把列表卡初筛通过但完整 JD 露馅（如 3 年社招/届别冲突/猎头）的岗位从 shortlisted 降级为 skipped。
   */
  saveFullJdJudgeResults(results, modelName) {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      UPDATE jobs
      SET llm_model = ?,
          llm_decision = ?,
          llm_score = ?,
          llm_track = ?,
          llm_reason = ?,
          needs_salary_check = ?,
          jd_quote = ?,
          resume_quote = ?,
          quote_verified = ?,
          custom_greeting = ?,
          greeting_warning = ?,
          status = CASE WHEN status IN ('new', 'shortlisted') THEN ? ELSE status END,
          result_note = CASE WHEN ? = 'skipped' AND status IN ('new', 'shortlisted') THEN ? ELSE result_note END,
          updated_at = ?
      WHERE job_key = ?
    `);

    let passed = 0;
    let skipped = 0;
    for (const r of results) {
      const nextStatus = r.decision === "pass" ? "shortlisted" : "skipped";
      stmt.run(
        String(modelName || ""),
        r.decision,
        r.score,
        r.track,
        r.reason,
        r.needs_salary_check ? 1 : 0,
        String(r.jd_quote || ""),
        String(r.resume_quote || ""),
        r.quote_verified ? 1 : 0,
        String(r.custom_greeting || ""),
        String(r.greeting_warning || ""),
        nextStatus,
        nextStatus,
        `full_jd_judge:${r.reason || "完整JD复核未通过"}`,
        now,
        r.job_key
      );
      if (r.decision === "pass") passed += 1;
      else skipped += 1;
    }
    return { passed, skipped };
  }

  getCompanyAppliedCount(company) {
    const norm = String(company || "").replace(/\s+/g, "").trim().toLowerCase();
    if (!norm) return 0;
    const row = this.db.prepare(`
      SELECT COUNT(*) AS cnt
      FROM jobs
      WHERE LOWER(REPLACE(TRIM(company), ' ', '')) = ?
        AND status IN ('applied', 'applying', 'uncertain')
    `).get(norm);
    return Number(row?.cnt || 0);
  }

  reserveAttempt(jobKey, dateStr = todayLocalDate(), configOverrides = {}) {
    const key = String(jobKey || "").trim();
    const job = this.getJob(key);
    if (!job || job.status !== "shortlisted") {
      return { ok: false, job_key: key, reserved: false, reason: job ? `状态不是 shortlisted (${job.status})` : "岗位不存在" };
    }
    const cfg = this.getConfig(configOverrides);
    const maxPerCompany = Number(cfg.maxPerCompany ?? 2);
    if (maxPerCompany > 0) {
      const cnt = this.getCompanyAppliedCount(job.company);
      if (cnt >= maxPerCompany) {
        return { ok: false, job_key: key, reserved: false, reason: `同公司已投达上限(${cnt}/${maxPerCompany})` };
      }
    }
    const offTarget = detectOffTargetRole(job, cfg);
    if (offTarget.blocked) {
      return { ok: false, job_key: key, reserved: false, reason: offTarget.reason };
    }
    const now = new Date().toISOString();
    const res = this.db.prepare(`
      UPDATE jobs
      SET status = 'applying', attempt_date = ?, result_note = 'attempt_reserved', updated_at = ?
      WHERE job_key = ? AND status = 'shortlisted'
    `).run(dateStr, now, key);
    return { ok: res.changes > 0, job_key: key, reserved: res.changes > 0 };
  }

  /**
   * 按用户配置的 citiesPriority 动态生成城市优先排序 SQL（不再写死任何单个城市）。
   */
  buildCityOrderClause(citiesPriority = []) {
    const cities = (citiesPriority || []).map((c) => String(c || "").trim()).filter(Boolean).slice(0, 12);
    if (!cities.length) return { sql: "", params: [] };
    const whens = cities.map((_, idx) => `WHEN city LIKE ? THEN ${idx}`);
    const params = cities.map((c) => `%${c}%`);
    return { sql: `(CASE ${whens.join(" ")} ELSE ${cities.length} END) ASC, `, params };
  }

  nextCandidate(options = {}, configOverrides = {}) {
    const dateStr = todayLocalDate();
    const cfg = this.getConfig(configOverrides);
    const run = this.ensureDailyRun(dateStr);
    const mix = this.getMixStatus(dateStr, configOverrides);
    const { dailyCap, targets, applied, reserved, remaining, preferredType } = mix;
    const todayApplied = applied.total;
    const effectiveToday = applied.total + reserved.total;
    const typeLabel = (t) => (t === "intern" ? "实习" : "非实习正式/校招");
    const mixBase = {
      jobMode: mix.jobMode,
      dailyCap,
      dailyCapMode: mix.dailyCapMode,
      dailyCapMin: mix.dailyCapMin,
      dailyCapMax: mix.dailyCapMax,
      mixRatio: mix.mixRatio,
      preferredType,
      mixTargets: targets,
      mixApplied: applied,
      mixReserved: reserved,
      mixRemaining: remaining
    };

    if (run.captcha_stopped) {
      return {
        ok: true,
        canContinue: false,
        stopReason: "CAPTCHA_CIRCUIT_BREAKER",
        message: "今日已触发验证码/风控熔断，已自动停止。请先在浏览器里手动确认正常后，再调用 reset_today_block 恢复。",
        todayApplied,
        ...mixBase
      };
    }
    const streakLimit = Number(cfg.uncertainStreakLimit) || 3;
    if (Number(run.uncertain_streak || 0) >= streakLimit) {
      return {
        ok: true,
        canContinue: false,
        stopReason: "UNCERTAIN_STREAK_BREAKER",
        message: `连续 ${run.uncertain_streak} 笔投递未拿到确认回执，已自动熔断保护账号。请在 BOSS 会话中核实后再解除。`,
        todayApplied,
        ...mixBase
      };
    }
    if (run.limit_reached || effectiveToday >= dailyCap) {
      return {
        ok: true,
        canContinue: false,
        stopReason: "DAILY_CAP_REACHED",
        message: `今日投递及预占已达设定的每日上限（已投 ${todayApplied} + 预占 ${reserved.total} / 上限 ${dailyCap}），停止继续投递。`,
        todayApplied,
        ...mixBase
      };
    }

    const cityFilter = String(options.city || "").trim();
    const queryFilter = String(options.query_tag || "").trim();
    const allowedKeys = Array.isArray(options.allowedJobKeys)
      ? options.allowedJobKeys.map((k) => String(k || "").trim()).filter(Boolean)
      : null;

    if (allowedKeys && allowedKeys.length === 0) {
      return {
        ok: true,
        canContinue: true,
        candidate: null,
        stopReason: "BATCH_APPROVALS_EXHAUSTED",
        message: "本批允许投递的候选集合已耗尽。",
        todayApplied,
        ...mixBase
      };
    }

    const baseClauses = ["status = 'shortlisted'"];
    const baseParams = [];
    if (cityFilter) {
      baseClauses.push("city LIKE ?");
      baseParams.push(`%${cityFilter}%`);
    }
    if (queryFilter) {
      baseClauses.push("query_tag = ?");
      baseParams.push(queryFilter);
    }
    if (allowedKeys && allowedKeys.length > 0) {
      baseClauses.push(`job_key IN (${allowedKeys.map(() => "?").join(",")})`);
      baseParams.push(...allowedKeys);
    }
    const maxPerCompany = Number(cfg.maxPerCompany ?? 2);
    if (maxPerCompany > 0) {
      baseClauses.push(`(
        SELECT COUNT(*) FROM jobs j2
        WHERE LOWER(REPLACE(TRIM(j2.company), ' ', '')) = LOWER(REPLACE(TRIM(jobs.company), ' ', ''))
          AND j2.status IN ('applied', 'applying', 'uncertain')
      ) < ?`);
      baseParams.push(maxPerCompany);
    }

    const typeClause = (t) => (t === "intern"
      ? "job_type = 'intern'"
      : "(job_type IS NULL OR job_type = '' OR job_type != 'intern')");

    const cityOrder = this.buildCityOrderClause(cfg.citiesPriority);

    const queryForType = (t) => this.db.prepare(`
      SELECT * FROM jobs
      WHERE ${[...baseClauses, typeClause(t)].join(" AND ")}
      ORDER BY ${cityOrder.sql}llm_score DESC, created_at ASC
      LIMIT 1
    `).get(...baseParams, ...cityOrder.params);

    const explicitType = String(options.job_type || "").trim().toLowerCase();
    let row = null;
    let appliedType = null;
    let isFallback = false;

    if (explicitType === "intern" || explicitType === "formal") {
      row = queryForType(explicitType);
      appliedType = row ? explicitType : null;
    } else {
      const desired = preferredType;
      const desiredRemaining = desired === "intern" ? remaining.intern : remaining.formal;
      if (desiredRemaining > 0) {
        row = queryForType(desired);
        if (row) appliedType = desired;
      }
      if (!row) {
        const other = desired === "intern" ? "formal" : "intern";
        const otherRemaining = other === "intern" ? remaining.intern : remaining.formal;
        if (otherRemaining > 0) {
          row = queryForType(other);
          if (row) {
            appliedType = other;
            isFallback = true;
          }
        }
      }
    }

    if (!row) {
      const hasAnyShortlisted = Boolean(this.db.prepare(`SELECT 1 FROM jobs WHERE ${baseClauses.join(" AND ")} LIMIT 1`).get(...baseParams));
      return {
        ok: true,
        canContinue: true,
        candidate: null,
        stopReason: hasAnyShortlisted ? "QUEUE_EMPTY_FOR_MIX" : "QUEUE_EMPTY",
        message: hasAnyShortlisted
          ? `当前待投队列缺少「${typeLabel(preferredType)}」候选（模式 ${mix.mixRatio}，剩余额度 正式 ${remaining.formal} / 实习 ${remaining.intern}），请先补充对应类型岗位。`
          : "当前待投队列（status=shortlisted）为空，请抓取新搜索页并运行 DeepSeek 批量判单。",
        todayApplied,
        ...mixBase
      };
    }

    const isCoffeeBreak = effectiveToday > 0 && effectiveToday % (cfg.coffeeBreakEvery || 10) === 0;
    const waitSec = isCoffeeBreak
      ? randInt(cfg.coffeeBreakMinSec || 45, cfg.coffeeBreakMaxSec || 75)
      : randInt(cfg.delayMinSec || 12, cfg.delayMaxSec || 24);

    return {
      ok: true,
      canContinue: true,
      candidate: row,
      appliedType,
      isFallback,
      todayApplied,
      remainingQuota: remaining.overall,
      recommendedWaitSec: waitSec,
      isCoffeeBreak,
      ...mixBase
    };
  }

  recordResult({ job_key, status, reason = "", jd_text = "", boss_active = "", salary_text = "", external_job_id = "" }) {
    const allowed = new Set(["applied", "skipped", "failed", "captcha_blocked", "limit_reached", "shortlisted", "new", "uncertain", "applying"]);
    if (!allowed.has(status)) {
      throw new Error(`非法状态: ${status}`);
    }
    const now = new Date().toISOString();
    const dateStr = todayLocalDate();
    this.ensureDailyRun(dateStr);

    if (status === "captcha_blocked") {
      this.db.prepare(`
        UPDATE daily_runs SET captcha_stopped = 1, last_event = ?, updated_at = ? WHERE run_date = ?
      `).run(String(reason || "captcha_detected").slice(0, 200), now, dateStr);
    } else if (status === "limit_reached") {
      this.db.prepare(`
        UPDATE daily_runs SET limit_reached = 1, last_event = ?, updated_at = ? WHERE run_date = ?
      `).run(String(reason || "boss_daily_limit").slice(0, 200), now, dateStr);
    } else if (status === "uncertain") {
      this.db.prepare(`
        UPDATE daily_runs SET uncertain_streak = uncertain_streak + 1, last_event = ?, updated_at = ? WHERE run_date = ?
      `).run(String(reason || "apply_confirmation_missing").slice(0, 200), now, dateStr);
    } else if (status === "applied") {
      this.db.prepare(`
        UPDATE daily_runs SET uncertain_streak = 0, last_event = 'applied_ok', updated_at = ? WHERE run_date = ?
      `).run(now, dateStr);
    }

    if (job_key) {
      const appliedDate = status === "applied" ? dateStr : "";
      const appliedAt = status === "applied" ? now : "";
      const attemptDate = (status === "uncertain" || status === "applying" || status === "applied") ? dateStr : "";
      const cleanJd = scrubPii(String(jd_text || ""));
      const sal = String(salary_text || "");
      this.db.prepare(`
        UPDATE jobs
        SET status = ?,
            result_note = CASE WHEN ? != '' THEN ? ELSE result_note END,
            jd_text = CASE WHEN length(?) > length(jd_text) THEN ? ELSE jd_text END,
            boss_active = CASE WHEN ? != '' THEN ? ELSE boss_active END,
            salary_text = CASE WHEN ? != '' AND NOT (? GLOB '*[\uE000-\uF8FF]*') THEN ? ELSE salary_text END,
            external_job_id = CASE WHEN external_job_id = '' AND ? != '' THEN ? ELSE external_job_id END,
            attempt_date = CASE WHEN ? != '' THEN ? ELSE attempt_date END,
            applied_date = CASE WHEN ? != '' THEN ? ELSE applied_date END,
            applied_at = CASE WHEN ? != '' THEN ? ELSE applied_at END,
            updated_at = ?
        WHERE job_key = ?
      `).run(
        status,
        String(reason || ""), String(reason || ""),
        cleanJd, cleanJd,
        String(boss_active || ""), String(boss_active || ""),
        sal, sal, sal,
        String(external_job_id || ""), String(external_job_id || ""),
        attemptDate, attemptDate,
        appliedDate, appliedDate,
        appliedAt, appliedAt,
        now,
        String(job_key)
      );
    }

    return {
      ok: true,
      job_key: job_key || "",
      status,
      stats: this.getStats(dateStr)
    };
  }

  importLegacyLedger(ledgerPath) {
    if (!ledgerPath || !fs.existsSync(ledgerPath)) {
      return { ok: false, error: `台账文件不存在: ${ledgerPath}` };
    }
    const raw = JSON.parse(fs.readFileSync(ledgerPath, "utf8"));
    const now = new Date().toISOString();
    const dateStr = raw.date || todayLocalDate();
    let importedApplied = 0;
    let importedSkipped = 0;

    const upsertStmt = this.db.prepare(`
      INSERT INTO jobs (
        job_key, city, company, title, job_type, salary_text, llm_track, llm_decision, llm_score,
        llm_reason, status, result_note, applied_date, applied_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(job_key) DO NOTHING
    `);

    for (const a of raw.applied || []) {
      const key = makeJobKey(a);
      const exists = this.findExistingByCompanyTitle(a.company, a.title);
      if (exists) continue;
      const jobType = classifyJobType({ title: a.title, salary_text: a.salary, llm_track: a.track });
      const res = upsertStmt.run(
        key,
        String(a.city || ""),
        String(a.company || ""),
        String(a.title || ""),
        jobType,
        String(a.salary || ""),
        String(a.track || ""),
        "pass",
        88,
        "从历史台账导入（已投递）",
        "applied",
        "legacy_ledger_import",
        dateStr,
        String(a.ts || now),
        String(a.ts || now),
        now
      );
      if (res.changes > 0) importedApplied += 1;
    }

    for (const s of raw.skipped || []) {
      const key = makeJobKey(s);
      const exists = this.findExistingByCompanyTitle(s.company, s.title);
      if (exists) continue;
      const jobType = classifyJobType({ title: s.title, salary_text: s.salary, llm_track: s.track });
      const res = upsertStmt.run(
        key,
        String(s.city || ""),
        String(s.company || ""),
        String(s.title || ""),
        jobType,
        String(s.salary || ""),
        String(s.track || ""),
        "skip",
        30,
        String(s.reason || "从历史台账导入（已跳过）"),
        "skipped",
        String(s.reason || "legacy_ledger_import"),
        "",
        "",
        String(s.ts || now),
        now
      );
      if (res.changes > 0) importedSkipped += 1;
    }

    return {
      ok: true,
      importedApplied,
      importedSkipped,
      stats: this.getStats(todayLocalDate())
    };
  }

  listJobs({ status = "", city = "", job_type = "", limit = 30 } = {}) {
    const clauses = [];
    const params = [];
    if (status) {
      clauses.push("status = ?");
      params.push(status);
    }
    if (city) {
      clauses.push("city LIKE ?");
      params.push(`%${city}%`);
    }
    const jt = String(job_type || "").trim().toLowerCase();
    if (jt === "intern") {
      clauses.push("job_type = 'intern'");
    } else if (jt === "formal") {
      clauses.push("(job_type IS NULL OR job_type = '' OR job_type != 'intern')");
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    return this.db.prepare(`
      SELECT job_key, job_url, external_job_id, city, query_tag, job_type, company, title, salary_text,
             experience_tag, education_tag, is_proxy, boss_active, llm_model, llm_decision, llm_score,
             llm_track, llm_reason, needs_salary_check, jd_quote, resume_quote, quote_verified,
             custom_greeting, greeting_warning, status, result_note, attempt_date, applied_date, applied_at, updated_at
      FROM jobs
      ${where}
      ORDER BY
        CASE status
          WHEN 'uncertain' THEN 0
          WHEN 'shortlisted' THEN 1
          WHEN 'new' THEN 2
          WHEN 'applied' THEN 3
          ELSE 4
        END,
        llm_score DESC,
        updated_at DESC
      LIMIT ?
    `).all(...params, Math.min(500, Math.max(1, Number(limit) || 30)));
  }

  getStats(dateStr = todayLocalDate(), configOverrides = {}) {
    const cfg = this.getConfig(configOverrides);
    const run = this.ensureDailyRun(dateStr);
    const mix = this.getMixStatus(dateStr, configOverrides);
    const byStatus = {};
    for (const r of this.db.prepare("SELECT status, COUNT(*) AS cnt FROM jobs GROUP BY status").all()) {
      byStatus[r.status] = r.cnt;
    }
    const todayApplied = mix.applied.total;
    const byCityApplied = this.db.prepare(
      "SELECT city, COUNT(*) AS cnt FROM jobs WHERE status = 'applied' GROUP BY city ORDER BY cnt DESC"
    ).all();
    const byTypeAppliedToday = this.db.prepare(
      "SELECT job_type, COUNT(*) AS cnt FROM jobs WHERE status = 'applied' AND applied_date = ? GROUP BY job_type"
    ).all(dateStr);
    const llmToday = this.getTodayLlmCost(dateStr);
    return {
      date: dateStr,
      dbPath: this.dbPath,
      profileConfigured: cfg.profileConfigured,
      profileName: cfg.profileName,
      jobMode: mix.jobMode,
      todayApplied,
      todayReserved: mix.reserved.total,
      dailyCap: mix.dailyCap,
      dailyCapMode: mix.dailyCapMode,
      dailyCapMin: mix.dailyCapMin,
      dailyCapMax: mix.dailyCapMax,
      dailyCapSource: mix.dailyCapSource,
      mixRatio: mix.mixRatio,
      mixLabel: mix.mixLabel,
      mixTargets: mix.targets,
      mixApplied: mix.applied,
      mixReserved: mix.reserved,
      mixRemaining: mix.remaining,
      nextPreferredType: mix.preferredType,
      remainingQuota: mix.remaining.overall,
      captchaStopped: Boolean(run.captcha_stopped),
      limitReached: Boolean(run.limit_reached),
      uncertainStreak: Number(run.uncertain_streak || 0),
      lastEvent: run.last_event || "",
      llmToday,
      counts: {
        total: Object.values(byStatus).reduce((a, b) => a + b, 0),
        new: byStatus.new || 0,
        shortlisted: byStatus.shortlisted || 0,
        applying: byStatus.applying || 0,
        uncertain: byStatus.uncertain || 0,
        applied: byStatus.applied || 0,
        skipped: byStatus.skipped || 0,
        failed: byStatus.failed || 0,
        captcha_blocked: byStatus.captcha_blocked || 0
      },
      byCityApplied,
      byTypeAppliedToday
    };
  }

  exportMarkdown(dateStr = todayLocalDate()) {
    const stats = this.getStats(dateStr);
    const applied = this.db.prepare(
      "SELECT city, company, title, job_type, salary_text, llm_track, llm_score, applied_at FROM jobs WHERE status = 'applied' AND applied_date = ? ORDER BY applied_at ASC"
    ).all(dateStr);
    const uncertain = this.db.prepare(
      "SELECT city, company, title, result_note, updated_at FROM jobs WHERE status IN ('uncertain', 'applying') AND attempt_date = ? ORDER BY updated_at DESC"
    ).all(dateStr);
    const shortlisted = this.db.prepare(
      "SELECT city, company, title, job_type, salary_text, llm_score, llm_reason FROM jobs WHERE status = 'shortlisted' ORDER BY llm_score DESC LIMIT 60"
    ).all();
    const typeLabel = (t) => (t === "intern" ? "实习" : "正式/校招");
    const capModeLabel = stats.dailyCapMode === "random"
      ? `每日随机 ${stats.dailyCapMin}~${stats.dailyCapMax}，当日抽中 ${stats.dailyCap} 并固定`
      : `固定 ${stats.dailyCap}`;

    const lines = [
      `# BOSS 直聘投递日报（${dateStr}）`,
      "",
      `- 求职画像：**${stats.profileName}**（投递模式：${stats.mixRatio}）`,
      `- 今日已投：**${stats.todayApplied} / ${stats.dailyCap}**（预占/待核实：${stats.todayReserved}；剩余额度：${stats.remainingQuota}；上限规则：${capModeLabel}）`,
      `- 配额进度：目标 正式 ${stats.mixTargets.formal} / 实习 ${stats.mixTargets.intern}；已投 正式 ${stats.mixApplied.formal} / 实习 ${stats.mixApplied.intern}`,
      `- 今日 AI 判单开销：${stats.llmToday.calls} 次调用，约 ¥${stats.llmToday.costRmb.toFixed(4)}（${stats.llmToday.promptTokens} in / ${stats.llmToday.completionTokens} out）`,
      `- 待投队列：${stats.counts.shortlisted} | 待判单：${stats.counts.new} | 待核实(uncertain)：${stats.counts.uncertain} | 已跳过：${stats.counts.skipped}`,
      `- 熔断状态：${stats.captchaStopped ? "已触发验证码熔断" : stats.limitReached ? "已达平台上限" : stats.uncertainStreak >= 3 ? "连续未确认回执熔断" : "正常"}`,
      "",
      "## 今日已投递",
      "| # | 城市 | 类型 | 公司 | 岗位 | 薪资 | 方向 | 评分 | 时间 |",
      "|---|---|---|---|---|---|---|---:|---|"
    ];
    applied.forEach((r, idx) => {
      const tm = (r.applied_at || "").slice(11, 19);
      lines.push(`| ${idx + 1} | ${r.city} | ${typeLabel(r.job_type)} | ${r.company} | ${r.title} | ${r.salary_text} | ${r.llm_track} | ${r.llm_score} | ${tm} |`);
    });
    if (uncertain.length) {
      lines.push("", "## 待人工核实（已锁防重发）", "| 城市 | 公司 | 岗位 | 备注 |", "|---|---|---|---|");
      for (const u of uncertain) {
        lines.push(`| ${u.city} | ${u.company} | ${u.title} | ${u.result_note} |`);
      }
    }
    if (shortlisted.length) {
      lines.push("", "## 待投高分队列（Top 60）", "| 评分 | 类型 | 城市 | 公司 | 岗位 | 薪资 | 理由 |", "|---:|---|---|---|---|---|---|");
      for (const s of shortlisted) {
        lines.push(`| ${s.llm_score} | ${typeLabel(s.job_type)} | ${s.city} | ${s.company} | ${s.title} | ${s.salary_text} | ${s.llm_reason} |`);
      }
    }
    return lines.join("\n");
  }
}

module.exports = {
  BossHunterDB,
  makeJobKey,
  extractExternalJobId,
  todayLocalDate,
  randInt
};
