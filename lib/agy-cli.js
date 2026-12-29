"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const DEFAULT_AGY_MODEL = "gemini-helium-high";
const DEFAULT_AGY_EFFORT = "high";
const VALID_EFFORTS = new Set(["none", "low", "medium", "high", "xhigh", "max"]);

const JUDGE_OUTPUT_SCHEMA = Object.freeze({
  type: "object",
  properties: {
    results: {
      type: "array",
      items: {
        type: "object",
        properties: {
          job_key: { type: "string" },
          decision: { type: "string", enum: ["pass", "skip"] },
          score: { type: "integer" },
          track: { type: "string" },
          reason: { type: "string" },
          needs_salary_check: { type: "boolean" },
          jd_quote: { type: "string" },
          resume_quote: { type: "string" },
          custom_greeting: { type: "string" }
        },
        required: [
          "job_key",
          "decision",
          "score",
          "track",
          "reason",
          "needs_salary_check",
          "jd_quote",
          "resume_quote",
          "custom_greeting"
        ]
      }
    }
  },
  required: ["results"]
});

function inferEffortFromModel(model, explicitEffort = "") {
  const eff = String(explicitEffort || "").trim().toLowerCase();
  if (VALID_EFFORTS.has(eff)) return eff;
  const m = String(model || "").trim().toLowerCase();
  const suffix = m.match(/-(xhigh|high|medium|low|none|max)$/);
  if (suffix) return suffix[1];
  return DEFAULT_AGY_EFFORT;
}

function resolveAgyBin(customPath = "") {
  const candidates = [
    String(customPath || "").trim(),
    String(typeof process !== "undefined" ? (process.env?.AGY_BIN || "") : "").trim()
  ].filter(Boolean);

  if (typeof process !== "undefined" && process.platform === "win32") {
    const localAppData = process.env?.LOCALAPPDATA || "";
    if (localAppData) {
      candidates.push(path.join(localAppData, "agy", "bin", "agy.exe"));
    }
  }

  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {
      // ignore
    }
  }
  return "agy";
}

function ensureIsolatedCwd(baseDir = "") {
  const target = baseDir
    ? path.join(path.resolve(baseDir), "agy-sandbox")
    : path.join(os.tmpdir(), "boss-job-hunter-agy-sandbox");
  try {
    fs.mkdirSync(target, { recursive: true });
    return target;
  } catch {
    return os.tmpdir();
  }
}

function parseAgyStreamJson(stdoutText) {
  const lines = String(stdoutText || "").split(/\r?\n/).filter((l) => l.trim());
  let initModel = "";
  let conversationId = "";
  let resultObj = null;

  for (const line of lines) {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev?.event === "init") {
      if (ev.init?.model) initModel = String(ev.init.model);
      if (ev.conversation_id) conversationId = String(ev.conversation_id);
    } else if (ev?.event === "result" && ev.result) {
      resultObj = ev.result;
      if (resultObj.conversation_id) conversationId = String(resultObj.conversation_id);
    }
  }

  if (!resultObj) {
    throw new Error("agy CLI 未返回 result 事件：" + String(stdoutText || "").slice(-400));
  }
  if (String(resultObj.status || "").toUpperCase() !== "SUCCESS") {
    throw new Error(`agy CLI 执行状态异常 (${resultObj.status || "UNKNOWN"}): ${String(resultObj.error || resultObj.response || "").slice(0, 300)}`);
  }

  const rawUsage = resultObj.usage || {};
  const usage = {
    prompt_tokens: Number(rawUsage.input_tokens || 0),
    prompt_cache_hit_tokens: Number(rawUsage.cache_read_tokens || 0),
    completion_tokens: Number(rawUsage.output_tokens || 0),
    thinking_tokens: Number(rawUsage.thinking_tokens || 0),
    total_tokens: Number(rawUsage.total_tokens || 0)
  };

  const text = resultObj.structured_output && typeof resultObj.structured_output === "object"
    ? JSON.stringify(resultObj.structured_output)
    : String(resultObj.response || "");

  if (!text.trim()) {
    throw new Error("agy CLI 返回内容为空");
  }

  return {
    text,
    model: initModel,
    conversationId,
    durationSeconds: Number(resultObj.duration_seconds || 0),
    usage
  };
}

function runQuickCommand(bin, args, { timeoutMs = 8000, cwd = os.tmpdir() } = {}) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let done = false;
    const finish = (res) => {
      if (done) return;
      done = true;
      resolve(res);
    };
    let child;
    try {
      child = spawn(bin, args, { cwd, shell: false, windowsHide: true });
    } catch (err) {
      finish({ ok: false, code: -1, stdout: "", stderr: String(err?.message || err) });
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish({ ok: false, code: -1, stdout, stderr: `timeout >${timeoutMs}ms` });
    }, timeoutMs);

    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", (err) => {
      clearTimeout(timer);
      finish({ ok: false, code: -1, stdout, stderr: String(err?.message || err) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      finish({ ok: code === 0, code, stdout, stderr });
    });
  });
}

async function detectAgyCli({ agyBin = "", includeDetails = false } = {}) {
  const bin = resolveAgyBin(agyBin);
  const ver = await runQuickCommand(bin, ["--version"], { timeoutMs: 5000 });
  if (!ver.ok) {
    return {
      ok: false,
      available: false,
      bin,
      version: "",
      error: `未检测到可用的 agy CLI (${bin})：${(ver.stderr || ver.stdout || "not found").trim().slice(0, 160)}`
    };
  }
  const version = (ver.stdout || ver.stderr).trim().split(/\r?\n/)[0] || "";
  if (!includeDetails) {
    return { ok: true, available: true, bin, version };
  }

  const [modelsRes, usageRes] = await Promise.all([
    runQuickCommand(bin, ["models"], { timeoutMs: 12000 }),
    runQuickCommand(bin, ["usage"], { timeoutMs: 12000 })
  ]);

  const availableModels = [];
  if (modelsRes.ok) {
    for (const line of modelsRes.stdout.split(/\r?\n/)) {
      const m = line.match(/^([a-z0-9][a-z0-9._-]+)\t+/i);
      if (m) availableModels.push(m[1]);
    }
  }
  const quotaSummary = usageRes.ok
    ? usageRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).join(" | ")
    : "";

  return {
    ok: true,
    available: true,
    bin,
    version,
    availableModels,
    quotaSummary
  };
}

function callAgyCliJson({
  agyBin = "",
  model = DEFAULT_AGY_MODEL,
  effort = "",
  system = "",
  userMessage = "",
  schema = JUDGE_OUTPUT_SCHEMA,
  timeoutMs = 180000,
  sandboxBaseDir = "",
  onSpawn = null
} = {}) {
  const bin = resolveAgyBin(agyBin);
  const resolvedModel = String(model || DEFAULT_AGY_MODEL).trim();
  const resolvedEffort = inferEffortFromModel(resolvedModel, effort);
  const cwd = ensureIsolatedCwd(sandboxBaseDir);
  const timeoutSec = Math.max(30, Math.round(timeoutMs / 1000));

  const content = [
    system,
    "",
    "【执行约束（强制）】",
    "- 禁止调用任何工具（不要读文件、不要执行命令、不要搜网页、不要调用子代理）。",
    "- 仅基于下方输入 JSON 一次性完成判断，直接输出严格符合 JSON schema 的结果。",
    "",
    "【输入数据】",
    userMessage
  ].join("\n");

  const args = [
    "--model", resolvedModel,
    "--effort", resolvedEffort,
    "--disable-slash-commands",
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--json-schema", JSON.stringify(schema),
    "--print-timeout", `${timeoutSec}s`
  ];

  const ndjson = JSON.stringify({ event: "user", message: { content } }) + "\n";

  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let child;
    try {
      child = spawn(bin, args, { cwd, shell: false, windowsHide: true });
    } catch (err) {
      reject(new Error(`启动 agy CLI 失败 (${bin}): ${err?.message || err}`));
      return;
    }

    if (typeof onSpawn === "function") onSpawn(child);

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch { /* ignore */ }
      reject(new Error(`agy CLI 判单超时（>${timeoutSec}s）`));
    }, timeoutMs + 5000);

    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`运行 agy CLI 出错 (${bin}): ${err?.message || err}`));
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`agy CLI 退出异常 (exit=${code}): ${(stderr || stdout).slice(-400)}`));
        return;
      }
      try {
        const parsed = parseAgyStreamJson(stdout);
        resolve({
          ...parsed,
          model: parsed.model || resolvedModel,
          effort: resolvedEffort,
          bin
        });
      } catch (err) {
        reject(err);
      }
    });

    child.stdin.write(ndjson, "utf8");
    child.stdin.end();
  });
}

module.exports = {
  DEFAULT_AGY_MODEL,
  DEFAULT_AGY_EFFORT,
  JUDGE_OUTPUT_SCHEMA,
  inferEffortFromModel,
  resolveAgyBin,
  parseAgyStreamJson,
  detectAgyCli,
  callAgyCliJson
};
