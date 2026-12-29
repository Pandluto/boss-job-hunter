"use strict";

const {
  DEFAULT_PROFILE,
  normalizeProfile,
  buildDeepSeekSystemPrompt,
  buildDeepSeekUserMessage,
  parseJudgeResponse,
  estimateDeepSeekCostRmb
} = require("./rules.js");
const {
  DEFAULT_AGY_MODEL,
  DEFAULT_AGY_EFFORT,
  detectAgyCli,
  callAgyCliJson
} = require("./agy-cli.js");

const DEEPSEEK_ENDPOINT = "https://api.deepseek.com/chat/completions";

function resolveApiKey(options = {}) {
  const fromOpt = String(options.deepseekApiKey || "").trim();
  if (fromOpt) return fromOpt;
  if (typeof process !== "undefined" && process.env) {
    const fromEnv = String(process.env.DEEPSEEK_API_KEY || "").trim();
    if (fromEnv) return fromEnv;
  }
  return "";
}

async function callDeepSeekHttp({ apiKey, model, system, userMessage, netFetch, timeoutMs = 45000 }) {
  const payload = JSON.stringify({
    model,
    temperature: 0.2,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: system },
      { role: "user", content: userMessage }
    ]
  });

  const headers = {
    "Content-Type": "application/json",
    "Authorization": `Bearer ${apiKey}`
  };

  let status;
  let bodyText;

  if (typeof netFetch === "function") {
    const res = await netFetch({
      url: DEEPSEEK_ENDPOINT,
      method: "POST",
      headers,
      body: payload,
      timeoutMs
    });
    status = Number(res?.status || 0);
    bodyText = String(res?.bodyText || "");
  } else {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(DEEPSEEK_ENDPOINT, {
        method: "POST",
        headers,
        body: payload,
        signal: controller.signal
      });
      status = res.status;
      bodyText = await res.text();
    } finally {
      clearTimeout(timer);
    }
  }

  if (status < 200 || status >= 300) {
    throw new Error(`DeepSeek API HTTP ${status}: ${bodyText.slice(0, 300)}`);
  }

  const json = JSON.parse(bodyText);
  const content = json?.choices?.[0]?.message?.content;
  if (!content) {
    throw new Error("DeepSeek API 返回为空：" + bodyText.slice(0, 240));
  }
  return {
    text: String(content),
    model: json?.model || model,
    usage: json?.usage || null
  };
}

async function resolvePiModelKey(piApi, preferredModelKey = "") {
  if (!piApi?.models?.list) return "";
  const models = await piApi.models.list();
  if (!Array.isArray(models) || !models.length) return "";
  if (preferredModelKey && models.some((m) => m.key === preferredModelKey)) {
    return preferredModelKey;
  }
  const deepseekModel = models.find((m) => /deepseek/i.test(`${m.key} ${m.label || ""} ${m.id || ""}`));
  if (deepseekModel) return deepseekModel.key;
  return models[0].key;
}

function canTryLocalAgy(options = {}) {
  if (options.disableAgyCli === true) return false;
  if (options.piApi && options.judgeMode !== "agy_cli") return false;
  return true;
}

async function judgeJobsBatch(jobs, options = {}) {
  if (!Array.isArray(jobs) || jobs.length === 0) {
    return { ok: true, results: [], provider: "none", model: "", cost: null };
  }
  const profile = normalizeProfile({ ...DEFAULT_PROFILE, ...(options.profile || {}) });
  if (!profile.profileConfigured && !options.allowUnconfigured) {
    throw new Error(
      "尚未配置求职画像（candidateSummary 与 tracks 为空）。请先在网页端「求职画像与 JD 规则」中载入模板并替换为你的真实经历，或运行 `node bin/boss-cli.mjs init-profile --template <模板名>`。"
    );
  }
  const model = String(options.deepseekModel || profile.deepseekModel || "deepseek-flash").trim();
  const agyModel = String(options.agyModel || profile.agyModel || DEFAULT_AGY_MODEL).trim();
  const agyEffort = String(options.agyEffort || profile.agyEffort || DEFAULT_AGY_EFFORT).trim();
  const agyBin = String(options.agyBin || profile.agyBin || "").trim();
  const judgeMode = String(options.judgeMode || profile.judgeMode || "auto").trim();
  const system = buildDeepSeekSystemPrompt(profile);
  const userMessage = buildDeepSeekUserMessage(jobs, {
    maxJdChars: options.maxJdChars || 900,
    stage: options.stage || "cards"
  });
  const apiKey = resolveApiKey(options);

  // 1) 强制 AGY CLI 模式（本地 CLI 配额，无需 DeepSeek API Key）
  const wantsExplicitAgy = judgeMode === "agy_cli";
  if (wantsExplicitAgy) {
    if (options.piApi && typeof options.agyCaller !== "function") {
      throw new Error(
        "当前处于 PI-Desktop 插件沙箱内，无法直接拉起本机 agy CLI。请双击 start-windows.bat / start-macos.command 使用本地网页工作台，或在插件内切到 auto / deepseek_api / pi_model 模式。"
      );
    }
    const useAgyCaller = typeof options.agyCaller === "function" ? options.agyCaller : callAgyCliJson;
    const out = await useAgyCaller({
      agyBin,
      model: agyModel,
      effort: agyEffort,
      system,
      userMessage,
      timeoutMs: options.timeoutMs || 180000,
      sandboxBaseDir: options.sandboxBaseDir || "",
      onSpawn: options.onSpawn
    });
    const results = parseJudgeResponse(out.text, jobs, profile);
    const usage = out.usage || {};
    const cost = {
      costRmb: 0,
      isPeak: false,
      billingMode: "agy_quota",
      promptTokens: Number(usage.prompt_tokens || 0),
      cacheHitTokens: Number(usage.prompt_cache_hit_tokens || 0),
      completionTokens: Number(usage.completion_tokens || 0)
    };
    if (options.db?.recordLlmUsage) {
      options.db.recordLlmUsage({ provider: "agy_cli", model: out.model || agyModel, ...cost });
    }
    return {
      ok: true,
      provider: "agy_cli",
      model: out.model || agyModel,
      effort: out.effort || agyEffort,
      usage: out.usage || null,
      cost,
      results
    };
  }

  // 2) DeepSeek HTTP API（auto 优先使用已配置的 DeepSeek Key，最省心稳定）
  if (judgeMode !== "pi_model" && apiKey) {
    const netFetch = options.piApi?.net?.fetch ? (req) => options.piApi.net.fetch(req) : null;
    const out = await callDeepSeekHttp({
      apiKey,
      model,
      system,
      userMessage,
      netFetch,
      timeoutMs: options.timeoutMs || 50000
    });
    const results = parseJudgeResponse(out.text, jobs, profile);
    const cost = estimateDeepSeekCostRmb(out.model, out.usage);
    if (options.db?.recordLlmUsage) {
      options.db.recordLlmUsage({ provider: "deepseek_api", model: out.model, ...cost });
    }
    return {
      ok: true,
      provider: "deepseek_api",
      model: out.model,
      usage: out.usage,
      cost,
      results
    };
  }

  // 3) auto 模式下无 DeepSeek Key 时，尝试回退本机 agy CLI（如用户已安装并登录）
  if (judgeMode === "auto" && canTryLocalAgy(options)) {
    const useAgyCaller = typeof options.agyCaller === "function" ? options.agyCaller : callAgyCliJson;
    const available = typeof options.agyCaller === "function"
      ? true
      : (await detectAgyCli({ agyBin, includeDetails: false })).available;
    if (available) {
      const out = await useAgyCaller({
        agyBin,
        model: agyModel,
        effort: agyEffort,
        system,
        userMessage,
        timeoutMs: options.timeoutMs || 180000,
        sandboxBaseDir: options.sandboxBaseDir || "",
        onSpawn: options.onSpawn
      });
      const results = parseJudgeResponse(out.text, jobs, profile);
      const usage = out.usage || {};
      const cost = {
        costRmb: 0,
        isPeak: false,
        billingMode: "agy_quota",
        promptTokens: Number(usage.prompt_tokens || 0),
        cacheHitTokens: Number(usage.prompt_cache_hit_tokens || 0),
        completionTokens: Number(usage.completion_tokens || 0)
      };
      if (options.db?.recordLlmUsage) {
        options.db.recordLlmUsage({ provider: "agy_cli", model: out.model || agyModel, ...cost });
      }
      return {
        ok: true,
        provider: "agy_cli",
        model: out.model || agyModel,
        effort: out.effort || agyEffort,
        usage: out.usage || null,
        cost,
        results
      };
    }
  }

  // 4) PI-Desktop 宿主模型（可选）
  if (judgeMode !== "deepseek_api" && options.piApi?.agent?.complete) {
    const modelKey = await resolvePiModelKey(options.piApi, options.piModelKey);
    if (!modelKey) {
      throw new Error(
        "未在 PI-Desktop 中找到可用模型，且插件内未配置 DeepSeek Key。请在 PI-Desktop 添加模型 Provider，或在插件面板保存 Key。"
      );
    }
    const res = await options.piApi.agent.complete({
      modelKey,
      system,
      messages: [{ role: "user", content: userMessage }]
    });
    const results = parseJudgeResponse(res?.text || "", jobs, profile);
    const cost = estimateDeepSeekCostRmb(modelKey, res?.usage);
    if (options.db?.recordLlmUsage) {
      options.db.recordLlmUsage({ provider: "pi_agent_complete", model: modelKey, ...cost });
    }
    return {
      ok: true,
      provider: "pi_agent_complete",
      model: modelKey,
      usage: res?.usage || null,
      cost,
      results
    };
  }

  throw new Error(
    "未检测到可用的 AI 判单引擎。请填入 DeepSeek API Key（最推荐，单页约 ¥0.07），或安装并登录本机 agy CLI 后切换到 agy_cli 模式。"
  );
}

async function testDeepSeekConnection(options = {}) {
  const judgeMode = String(options.judgeMode || "auto").trim();
  const agyModel = String(options.agyModel || DEFAULT_AGY_MODEL).trim();
  const agyEffort = String(options.agyEffort || DEFAULT_AGY_EFFORT).trim();
  const agyBin = String(options.agyBin || "").trim();
  const apiKey = resolveApiKey(options);
  const model = String(options.deepseekModel || "deepseek-flash").trim();
  const netFetch = options.piApi?.net?.fetch ? (req) => options.piApi.net.fetch(req) : null;

  if (judgeMode === "agy_cli") {
    if (options.piApi) {
      return { ok: false, provider: "agy_cli", error: "PI-Desktop 插件沙箱不支持直接拉起 agy CLI，请在本地网页工作台测试。" };
    }
    const probe = await detectAgyCli({ agyBin, includeDetails: true });
    return probe.available
      ? { ok: true, provider: "agy_cli", selectedModel: agyModel, effort: agyEffort, bin: probe.bin, version: probe.version, availableModels: probe.availableModels, quotaSummary: probe.quotaSummary }
      : { ok: false, provider: "agy_cli", error: probe.error };
  }

  if (judgeMode !== "pi_model" && apiKey) {
    const headers = { Authorization: `Bearer ${apiKey}` };
    let status;
    let bodyText;
    if (netFetch) {
      const r = await netFetch({ url: "https://api.deepseek.com/models", method: "GET", headers, timeoutMs: 12000 });
      status = Number(r?.status || 0);
      bodyText = String(r?.bodyText || "");
    } else {
      const r = await fetch("https://api.deepseek.com/models", { headers });
      status = r.status;
      bodyText = await r.text();
    }
    if (status < 200 || status >= 300) {
      return { ok: false, provider: "deepseek_api", error: `HTTP ${status}: ${bodyText.slice(0, 200)}` };
    }
    const data = JSON.parse(bodyText);
    const ids = (data?.data || []).map((m) => m.id);
    return { ok: true, provider: "deepseek_api", selectedModel: model, availableModels: ids };
  }

  if (judgeMode === "auto" && canTryLocalAgy(options)) {
    const probe = await detectAgyCli({ agyBin, includeDetails: true });
    if (probe.available) {
      return { ok: true, provider: "agy_cli", selectedModel: agyModel, effort: agyEffort, bin: probe.bin, version: probe.version, availableModels: probe.availableModels, quotaSummary: probe.quotaSummary };
    }
  }

  if (options.piApi?.models?.list) {
    const modelKey = await resolvePiModelKey(options.piApi, options.piModelKey);
    return modelKey
      ? { ok: true, provider: "pi_agent_complete", selectedModel: modelKey, availableModels: [modelKey] }
      : { ok: false, provider: "pi_agent_complete", error: "PI-Desktop 尚未配置可用模型，且插件未填写 Key" };
  }
  return { ok: false, error: "未配置 DeepSeek API Key，且未检测到可用的本机 agy CLI" };
}

module.exports = {
  DEEPSEEK_ENDPOINT,
  resolveApiKey,
  judgeJobsBatch,
  testDeepSeekConnection,
  testAiConnection: testDeepSeekConnection
};
