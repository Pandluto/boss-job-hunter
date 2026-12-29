#!/usr/bin/env node
/**
 * BOSS Job Hunter 本地一键网页端工作台（零外部依赖，仅监听 127.0.0.1）
 * 用法：
 *   node bin/boss-app.mjs [--port 3847] [--no-open]
 *   或 Windows 双击根目录「双击启动.bat」 / macOS 双击「start.command」
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { BossHunterDB, todayLocalDate } = require(path.join(ROOT, "lib", "db.js"));
const { PipelineRunner } = require(path.join(ROOT, "lib", "runner.js"));
const { listProfileTemplates, getProfileTemplate } = require(path.join(ROOT, "lib", "templates.js"));
const { CITY_CODES, EXPERIENCE_CODES, SALARY_CODES, DEGREE_CODES, JOB_TYPE_CODES, buildBossSearchUrl } = require(path.join(ROOT, "lib", "boss-codes.js"));
const { saveLocalDeepSeekKey, getSecretStatus } = require(path.join(ROOT, "lib", "secrets.js"));
const { summarizeHistory } = require(path.join(ROOT, "lib", "history-log.js"));

function parseArgs(argv) {
  const opts = { port: 3847, open: true };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--port" && argv[i + 1]) { opts.port = Number(argv[i + 1]) || 3847; i += 1; }
    else if (a === "--no-open") opts.open = false;
    else if (a === "--data-dir" && argv[i + 1]) { opts.dataDir = path.resolve(argv[i + 1]); i += 1; }
  }
  return opts;
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(body);
}

async function readBodyJson(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 2 * 1024 * 1024) throw new Error("请求体过大");
    chunks.push(c);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? JSON.parse(raw) : {};
}

function openBrowser(url) {
  try {
    if (process.platform === "win32") {
      spawn("cmd.exe", ["/c", "start", "", url], { detached: true, stdio: "ignore", windowsHide: true }).unref();
    } else if (process.platform === "darwin") {
      spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
    }
  } catch {
    // ignore
  }
}

export function createAppServer({ rootDir = ROOT, dataDir = path.join(ROOT, "data") } = {}) {
  const dbPath = path.join(dataDir, "boss_hunter.sqlite");
  const runner = new PipelineRunner({ rootDir, dataDir, dbPath });
  const sseClients = new Set();

  runner.on("event", (ev) => {
    const payload = `data: ${JSON.stringify(ev)}\n\n`;
    for (const client of sseClients) {
      try { client.write(payload); } catch { sseClients.delete(client); }
    }
  });

  async function buildFullState() {
    const env = await runner.checkEnvironment();
    const db = new BossHunterDB(dbPath);
    try {
      const config = db.getConfig();
      const jobs = db.listJobs({ limit: 200 });
      return {
        ok: true,
        env: {
          nodeVersion: env.nodeVersion,
          egoAvailable: env.egoAvailable,
          egoVersion: env.egoVersion,
          agyAvailable: env.agyAvailable,
          agyVersion: env.agyVersion,
          judgeMode: env.judgeMode,
          agyModel: env.agyModel,
          agyEffort: env.agyEffort,
          secret: env.secret
        },
        stats: env.stats,
        config,
        templates: listProfileTemplates().map((t) => ({ id: t.id, name: t.name, description: t.description })),
        dictionaries: {
          cities: Object.keys(CITY_CODES),
          experiences: Object.keys(EXPERIENCE_CODES),
          salaries: Object.keys(SALARY_CODES),
          degrees: Object.keys(DEGREE_CODES),
          jobTypes: Object.keys(JOB_TYPE_CODES)
        },
        batch: runner.getCurrentReviewBatch(),
        history: summarizeHistory(dataDir, todayLocalDate()),
        runner: runner.getStatus(),
        jobs
      };
    } finally {
      db.close();
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const parsed = new URL(req.url || "/", "http://127.0.0.1");
      const pathname = parsed.pathname;
      const method = req.method || "GET";

      if (method === "GET" && (pathname === "/" || pathname === "/index.html")) {
        const htmlPath = path.join(rootDir, "views", "app.html");
        const html = fs.readFileSync(htmlPath, "utf8");
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(html);
        return;
      }

      if (method === "GET" && pathname === "/api/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          "Connection": "keep-alive"
        });
        res.write(`data: ${JSON.stringify({ type: "hello", runner: runner.getStatus() })}\n\n`);
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }

      if (method === "GET" && pathname === "/api/state") {
        sendJson(res, 200, await buildFullState());
        return;
      }

      if (method === "GET" && pathname === "/api/screenshot/top") {
        const imgPath = path.join(dataDir, "flow", "search-page-top.png");
        if (!fs.existsSync(imgPath)) {
          res.writeHead(404);
          res.end("No screenshot yet");
          return;
        }
        res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-store" });
        fs.createReadStream(imgPath).pipe(res);
        return;
      }

      if (method === "GET" && pathname === "/api/export/markdown") {
        const db = new BossHunterDB(dbPath);
        try {
          sendJson(res, 200, { ok: true, markdown: db.exportMarkdown(todayLocalDate()) });
        } finally {
          db.close();
        }
        return;
      }

      if (method === "POST" && pathname === "/api/profile") {
        const body = await readBodyJson(req);
        const db = new BossHunterDB(dbPath);
        try {
          db.setConfig(body);
        } finally {
          db.close();
        }
        sendJson(res, 200, await buildFullState());
        return;
      }

      if (method === "POST" && pathname === "/api/template") {
        const body = await readBodyJson(req);
        const tpl = getProfileTemplate(body.templateId);
        if (!tpl) { sendJson(res, 404, { ok: false, error: `未找到模板: ${body.templateId}` }); return; }
        const db = new BossHunterDB(dbPath);
        try {
          db.setConfig(tpl.profile);
        } finally {
          db.close();
        }
        sendJson(res, 200, await buildFullState());
        return;
      }

      if (method === "POST" && pathname === "/api/settings") {
        const body = await readBodyJson(req);
        if (typeof body.deepseekApiKey === "string" && body.deepseekApiKey.trim()) {
          saveLocalDeepSeekKey(dataDir, body.deepseekApiKey);
        } else if (body.clearApiKey === true) {
          saveLocalDeepSeekKey(dataDir, "");
        }
        const patch = {};
        for (const k of ["dailyCapMin", "dailyCapMax", "delayMinSec", "delayMaxSec", "maxPerCompany", "judgeMode", "agyModel", "agyEffort", "deepseekModel"]) {
          if (body[k] !== undefined && body[k] !== "") patch[k] = body[k];
        }
        if (Object.keys(patch).length) {
          const db = new BossHunterDB(dbPath);
          try { db.setConfig(patch); } finally { db.close(); }
        }
        sendJson(res, 200, { ...(await buildFullState()), secret: getSecretStatus(dataDir) });
        return;
      }

      if (method === "POST" && pathname === "/api/test-ai") {
        const result = await runner.testAiConnection();
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/api/build-url") {
        const body = await readBodyJson(req);
        sendJson(res, 200, { ok: true, url: buildBossSearchUrl(body) });
        return;
      }

      if (method === "POST" && pathname === "/api/reset-block") {
        const db = new BossHunterDB(dbPath);
        try { db.resetTodayBlock(todayLocalDate()); } finally { db.close(); }
        sendJson(res, 200, await buildFullState());
        return;
      }

      if (method === "POST" && pathname === "/api/run/collect") {
        const body = await readBodyJson(req);
        if (runner.state.busy) {
          sendJson(res, 409, { ok: false, error: "当前已有任务在运行中，请等待完成或点击停止。" });
          return;
        }
        runner.runCollectAndReview(body).catch(() => { /* error already logged & emitted via SSE */ });
        sendJson(res, 202, { ok: true, started: true, stage: "starting" });
        return;
      }

      if (method === "POST" && pathname === "/api/run/apply") {
        const body = await readBodyJson(req);
        if (runner.state.busy) {
          sendJson(res, 409, { ok: false, error: "当前已有任务在运行中，请等待完成或点击停止。" });
          return;
        }
        runner.runApplySelected(body).catch(() => { /* error already logged & emitted via SSE */ });
        sendJson(res, 202, { ok: true, started: true, stage: "applying" });
        return;
      }

      if (method === "POST" && pathname === "/api/run/stop") {
        sendJson(res, 200, runner.stopActive());
        return;
      }

      if (method === "POST" && pathname === "/api/run/finish") {
        const result = await runner.runFinishBrowser();
        sendJson(res, 200, result);
        return;
      }

      sendJson(res, 404, { ok: false, error: `Not Found: ${pathname}` });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: String(err?.message || err) });
    }
  });

  return { server, runner };
}

function listenWithFallback(server, startPort, maxTries = 12) {
  return new Promise((resolve, reject) => {
    let port = startPort;
    const tryListen = () => {
      const onErr = (err) => {
        if (err.code === "EADDRINUSE" && port - startPort < maxTries) {
          port += 1;
          tryListen();
        } else {
          reject(err);
        }
      };
      server.once("error", onErr);
      server.listen(port, "127.0.0.1", () => {
        server.removeListener("error", onErr);
        resolve(port);
      });
    };
    tryListen();
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  const { server } = createAppServer({
    rootDir: ROOT,
    dataDir: opts.dataDir || path.join(ROOT, "data")
  });
  listenWithFallback(server, opts.port).then((port) => {
    const url = `http://127.0.0.1:${port}`;
    console.log("=====================================================");
    console.log("  BOSS Job Hunter 本地网页工作台已启动（仅本机可访问）");
    console.log(`  访问地址: ${url}`);
    console.log("  关闭本窗口即可停止服务；所有数据仅保存在本地 data/ 目录。");
    console.log("=====================================================");
    if (opts.open) openBrowser(url);
  }).catch((err) => {
    console.error("启动失败:", err);
    process.exit(1);
  });
}
