#!/usr/bin/env node
/**
 * BOSS Job Hunter 通用版 CLI（任意专业/行业/操作系统可移植）
 * 默认读取系统环境变量 DEEPSEEK_API_KEY；SQLite 默认位于本插件 data/boss_hunter.sqlite（可用 --db 或 BOSS_HUNTER_DB 覆盖）。
 *
 * 常用命令：
 *   node bin/boss-cli.mjs list-templates
 *   node bin/boss-cli.mjs init-profile --template finance-accounting --resume my_resume.txt --cities 北京,上海 --tracks "财务分析,商业分析"
 *   node bin/boss-cli.mjs build-search --city 上海 --query 财务分析 --exp 应届 --salary 10-20K --write
 *   node bin/boss-cli.mjs stats
 *   node bin/boss-cli.mjs plan
 *   node bin/boss-cli.mjs test-deepseek
 *   node bin/boss-cli.mjs judge --limit 25
 *   node bin/boss-cli.mjs next
 *   node bin/boss-cli.mjs record --key boss:xxxx --status applied --reason "已发招呼"
 *   node bin/boss-cli.mjs export
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { BossHunterDB, todayLocalDate } = require(path.join(ROOT, "lib", "db.js"));
const { judgeJobsBatch, testDeepSeekConnection } = require(path.join(ROOT, "lib", "deepseek.js"));
const { listProfileTemplates, getProfileTemplate } = require(path.join(ROOT, "lib", "templates.js"));
const { buildBossSearchUrl } = require(path.join(ROOT, "lib", "boss-codes.js"));

const DEFAULT_DB = path.join(ROOT, "data", "boss_hunter.sqlite");
const DEFAULT_FLOW_DIR = path.join(ROOT, "data", "flow");

function parseArgs(argv) {
  const cmd = argv[0] || "stats";
  const opts = {};
  const positional = [];
  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        opts[key] = true;
      } else {
        opts[key] = next;
        i += 1;
      }
    } else {
      positional.push(token);
    }
  }
  return { cmd, opts, positional };
}

function printJson(obj) {
  process.stdout.write(JSON.stringify(obj, null, 2) + "\n");
}

async function readStdinIfAny() {
  if (process.stdin.isTTY) return "";
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8").trim();
}

async function main() {
  const { cmd, opts, positional } = parseArgs(process.argv.slice(2));
  const dbPath = String(opts.db || process.env.BOSS_HUNTER_DB || DEFAULT_DB);
  const flowDir = String(opts["flow-dir"] || process.env.BOSS_HUNTER_FLOW_DIR || DEFAULT_FLOW_DIR);
  const db = new BossHunterDB(dbPath);

  try {
    switch (cmd) {
      case "list-templates":
        printJson({
          ok: true,
          templates: listProfileTemplates().map((t) => ({ id: t.id, name: t.name, description: t.description }))
        });
        break;

      case "init-profile": {
        let patch = {};
        if (opts.template) {
          const tpl = getProfileTemplate(opts.template);
          if (!tpl) throw new Error(`未找到模板: ${opts.template}（先运行 list-templates 查看可用模板）`);
          patch = { ...tpl.profile };
        }
        if (opts.file) {
          const fromFile = JSON.parse(fs.readFileSync(path.resolve(opts.file), "utf8"));
          patch = { ...patch, ...(fromFile.profile || fromFile) };
        }
        if (opts.resume) {
          patch.candidateSummary = fs.readFileSync(path.resolve(opts.resume), "utf8").trim();
        }
        if (opts.summary) patch.candidateSummary = String(opts.summary);
        if (opts.name) patch.profileName = String(opts.name);
        if (opts.status) patch.candidateStatus = String(opts.status);
        if (opts.cohort !== undefined) patch.candidateCohort = String(opts.cohort === true ? "" : opts.cohort);
        if (opts.edu) patch.candidateEducation = String(opts.edu);
        if (opts.years !== undefined) patch.candidateYearsExp = Number(opts.years);
        if (opts.cities) patch.citiesPriority = String(opts.cities);
        if (opts.tracks) patch.tracks = String(opts.tracks);
        if (opts["must-have"]) patch.customJdMustHave = String(opts["must-have"]);
        if (opts.reject) patch.customJdRejectKeywords = String(opts.reject);
        if (opts.mode) patch.jobMode = String(opts.mode);
        if (opts["min-k"] !== undefined) patch.fulltimeSalaryMinK = Number(opts["min-k"]);
        if (opts["max-k"] !== undefined) patch.fulltimeSalaryMaxK = Number(opts["max-k"]);
        if (opts["intern-min"] !== undefined) patch.internDailyMinYuan = Number(opts["intern-min"]);
        if (opts.activity) patch.minBossActivity = String(opts.activity);
        if (opts["allow-proxy"] !== undefined) patch.allowProxy = String(opts["allow-proxy"]) !== "false";

        const updated = db.setConfig(patch);
        printJson({ ok: true, profileConfigured: updated.profileConfigured, config: updated });
        break;
      }

      case "export-profile": {
        const cfg = db.getConfig();
        const json = JSON.stringify(cfg, null, 2);
        if (opts.file) {
          fs.mkdirSync(path.dirname(path.resolve(opts.file)), { recursive: true });
          fs.writeFileSync(path.resolve(opts.file), json + "\n", "utf8");
          printJson({ ok: true, exportedTo: path.resolve(opts.file) });
        } else {
          process.stdout.write(json + "\n");
        }
        break;
      }

      case "import-profile": {
        const filePath = opts.file || positional[0];
        if (!filePath) throw new Error("请通过 --file <profile.json> 指定配置文件路径");
        const raw = JSON.parse(fs.readFileSync(path.resolve(filePath), "utf8"));
        const updated = db.setConfig(raw.profile || raw);
        printJson({ ok: true, profileConfigured: updated.profileConfigured, config: updated });
        break;
      }

      case "build-search": {
        const city = String(opts.city || "全国").trim();
        const query = String(opts.query || positional[0] || "").trim();
        const experience = String(opts.exp || opts.experience || "").trim();
        const salary = String(opts.salary || "").trim();
        const degree = String(opts.degree || "").trim();
        const jobType = String(opts["job-type"] || opts.jobType || "").trim();
        const targetCards = Math.max(5, Math.min(80, Number(opts.target || opts.targetCards) || 30));
        const url = buildBossSearchUrl({ city, query, experience, salary, degree, jobType });
        const queryTag = String(opts["query-tag"] || opts.queryTag || `${city}-${query || "全部"}${experience ? `-${experience}` : ""}`);
        const req = { url, city: city === "全国" ? "" : city, queryTag, targetCards };
        let writtenTo = "";
        if (opts.write) {
          fs.mkdirSync(flowDir, { recursive: true });
          writtenTo = path.join(flowDir, "search-request.json");
          fs.writeFileSync(writtenTo, JSON.stringify(req, null, 2) + "\n", "utf8");
        }
        printJson({ ok: true, request: req, writtenTo });
        break;
      }

      case "stats":
        printJson({ ok: true, ...db.getStats(todayLocalDate()) });
        break;

      case "plan":
      case "mix":
        printJson({ ok: true, ...db.getMixStatus(todayLocalDate()) });
        break;

      case "test-deepseek": {
        const res = await testDeepSeekConnection({
          deepseekModel: opts.model || db.getConfig().deepseekModel
        });
        printJson(res);
        if (!res.ok) process.exitCode = 1;
        break;
      }

      case "import-ledger": {
        const ledgerPath = positional[0] || opts.file || "";
        if (!ledgerPath) throw new Error("请指定历史台账文件路径：import-ledger --file <path>");
        printJson(db.importLegacyLedger(ledgerPath));
        break;
      }

      case "ingest": {
        let rawText = "";
        if (opts.file) {
          rawText = fs.readFileSync(path.resolve(opts.file), "utf8");
        } else {
          rawText = await readStdinIfAny();
        }
        if (!rawText) throw new Error("请通过 --file <json> 或 stdin 传入岗位列表 JSON");
        const parsed = JSON.parse(rawText);
        const jobs = Array.isArray(parsed) ? parsed : (parsed.jobs || parsed.cards || []);
        printJson(
          db.ingestPage(jobs, {
            city: opts.city || "",
            query_tag: opts["query-tag"] || opts.queryTag || ""
          })
        );
        break;
      }

      case "judge": {
        const limit = Math.min(25, Math.max(1, Number(opts.limit) || 25));
        const pending = db.getPendingForJudge(limit, opts.city || "");
        if (!pending.length) {
          printJson({ ok: true, judgedCount: 0, message: "没有待判单岗位（status=new）", stats: db.getStats() });
          break;
        }
        const cfg = db.getConfig();
        const model = String(opts.model || cfg.deepseekModel || "deepseek-flash");
        const out = await judgeJobsBatch(pending, {
          profile: cfg,
          deepseekModel: model,
          judgeMode: "deepseek_api",
          db
        });
        const saved = db.saveJudgeResults(out.results, `${out.provider}:${out.model}`);
        printJson({
          ok: true,
          provider: out.provider,
          model: out.model,
          usage: out.usage,
          cost: out.cost || null,
          judgedCount: out.results.length,
          passed: saved.passed,
          skipped: saved.skipped,
          results: out.results,
          stats: db.getStats()
        });
        break;
      }

      case "next":
        printJson(db.nextCandidate({ city: opts.city || "", query_tag: opts["query-tag"] || "", job_type: opts.type || "" }));
        break;

      case "record": {
        const key = String(opts.key || positional[0] || "");
        const status = String(opts.status || positional[1] || "");
        if (!status) throw new Error("用法: record --key <job_key> --status <applied|skipped|uncertain|captcha_blocked|limit_reached> [--reason ...]");
        printJson(
          db.recordResult({
            job_key: key,
            status,
            reason: opts.reason || "",
            jd_text: opts.jd || "",
            boss_active: opts.boss || "",
            salary_text: opts.salary || ""
          })
        );
        break;
      }

      case "list":
        printJson({
          ok: true,
          jobs: db.listJobs({
            status: opts.status || "",
            city: opts.city || "",
            job_type: opts.type || "",
            limit: Number(opts.limit) || 30
          })
        });
        break;

      case "export":
        process.stdout.write(db.exportMarkdown(todayLocalDate()) + "\n");
        break;

      case "reset-block":
        printJson({ ok: true, stats: db.resetTodayBlock(todayLocalDate()) });
        break;

      case "config":
        if (opts.set) {
          const patch = JSON.parse(opts.set);
          printJson({ ok: true, config: db.setConfig(patch) });
        } else {
          printJson({ ok: true, config: db.getConfig() });
        }
        break;

      default:
        printJson({
          ok: false,
          error: `未知命令: ${cmd}`,
          commands: [
            "list-templates", "init-profile", "export-profile", "import-profile", "build-search",
            "stats", "plan", "test-deepseek", "import-ledger", "ingest", "judge", "next", "record", "list", "export", "reset-block", "config"
          ]
        });
        process.exitCode = 1;
    }
  } finally {
    db.close();
  }
}

main().catch((err) => {
  printJson({ ok: false, error: String(err?.message || err) });
  process.exit(1);
});
