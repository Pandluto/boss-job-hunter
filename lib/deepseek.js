"use strict";

const {
  DEFAULT_PROFILE,
  normalizeProfile,
  buildDeepSeekSystemPrompt,
  buildDeepSeekUserMessage,
  parseJudgeResponse,
  estimateDeepSeekCostRmb
} = require("./rules.js");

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

async function judgeJobsBatch(jobs, options = {}) {
  if (!Array.isArray(jobs) || jobs.length === 0) {
    return { ok: true, results: [], provider: "none", model: "", cost: null };
  }
  const profile = normalizeProfile({ ...DEFAULT_PROFILE, ...(options.profile || {}) });
  if (!profile.profileConfigured && !options.allowUnconfigured) {
    throw new Error(
      "尚未配置求职画像（candidateSummary 与 tracks 为空）。请先在插件面板「求职画像与 JD 规则」中填写你的简历与需求，或运行 `node bin/boss-cli.mjs init-profile --template <模板名>`。"
    );
  }
  const model = String(options.deepseekModel || profile.deepseekModel || "deepseek-flash").trim();
  const judgeMode = String(options.judgeMode || profile.judgeMode || "auto").trim();
  const system = buildDeepSeekSystemPrompt(profile);
  const userMessage = buildDeepSeekUserMessage(jobs, {
    maxJdChars: options.maxJdChars || 900,
    stage: options.stage || "cards"
  });
  const apiKey = resolveApiKey(options);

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

  if (judgeMode !== "deepseek_api" && options.piApi?.agent?.complete) {
    const modelKey = await resolvePiModelKey(options.piApi, options.piModelKey);
    if (!modelKey) {
      throw new Error(
        "未在 PI-Desktop 中找到可用模型，且插件内未配置 DeepSeek Key。请在 PI-Desktop 添加模型 Provider，或在插件面板保存 Key，或用 CLI 运行 `node bin/boss-cli.mjs judge`（读取系统环境变量 DEEPSEEK_API_KEY）。"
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
    "未检测到 DEEPSEEK_API_KEY。如在 PI-Desktop 插件中运行，请在 PI-Desktop 设置中配置模型或在插件面板填入 Key；如在命令行运行，请先配置环境变量 DEEPSEEK_API_KEY。"
  );
}

async function testDeepSeekConnection(options = {}) {
  const apiKey = resolveApiKey(options);
  const model = String(options.deepseekModel || "deepseek-flash").trim();
  const netFetch = options.piApi?.net?.fetch ? (req) => options.piApi.net.fetch(req) : null;
  if (apiKey) {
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

  if (options.piApi?.models?.list) {
    const modelKey = await resolvePiModelKey(options.piApi, options.piModelKey);
    return modelKey
      ? { ok: true, provider: "pi_agent_complete", selectedModel: modelKey, availableModels: [modelKey] }
      : { ok: false, provider: "pi_agent_complete", error: "PI-Desktop 尚未配置可用模型，且插件未填写 Key" };
  }
  return { ok: false, error: "环境变量 DEEPSEEK_API_KEY 未设置" };
}

module.exports = {
  DEEPSEEK_ENDPOINT,
  resolveApiKey,
  judgeJobsBatch,
  testDeepSeekConnection
};
