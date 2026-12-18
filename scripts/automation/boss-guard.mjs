/**
 * 共享浏览器守卫（通用版）：
 * 1) 全流程前置/后置检测验证码、滑块、登录弹层与平台每日上限；命中立即 handOff 交还人工，绝不尝试绕过。
 * 2) 搜索页渲染筛选栏回读（确认城市/关键词/求职类型/薪资/经验真正生效）。
 * 3) 自然随机阅读延时与诚实薪资展示。
 */

export const SPACE_NAME = "boss-job-hunter-flow";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function randMs(minMs, maxMs) {
  const lo = Math.min(minMs, maxMs);
  const hi = Math.max(minMs, maxMs);
  return Math.floor(Math.random() * (hi - lo + 1)) + lo;
}

export async function openFlowTask() {
  const entry = (await listTaskSpaces()).find((s) => s.name === SPACE_NAME);
  if (!entry) return await createTaskSpace(SPACE_NAME);
  if (entry.ownership === "user") return await claimTaskSpace(SPACE_NAME);
  return await useTaskSpace(SPACE_NAME);
}

/**
 * 统一的人机验证 / 掉登录 / 平台沟通上限检测（只读检查，绝不点击或绕过验证）。
 * 返回 null 表示页面正常；否则返回 { kind: "captcha"|"login"|"platform_limit", detail, url }。
 */
export async function detectHitlGate(page) {
  const info = await page.evaluate(() => {
    const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();
    const isVisible = (el) => {
      if (!el) return false;
      try {
        const st = getComputedStyle(el);
        if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity || "1") === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      } catch {
        return false;
      }
    };

    const url = location.href;
    const title = document.title || "";
    const captchaSelectors = [
      ".geetest_holder",
      ".geetest_panel",
      ".nc_wrapper",
      "#nc_1_n1z",
      "#tcaptcha_transform",
      "iframe[src*='captcha']",
      "iframe[src*='geetest']",
      "iframe[src*='verify']",
      "[class*='captcha-modal']",
      "[class*='verify-slider']",
      "#verify-slider"
    ];
    const matchedCaptcha = captchaSelectors.filter((sel) => {
      try { return [...document.querySelectorAll(sel)].some(isVisible); } catch { return false; }
    });

    const loginSelectors = [
      ".login-dialog",
      ".sign-dialog",
      ".boss-login-dialog",
      "[class*='login-modal']",
      "input[type='password']",
      "[class*='qrcode-login']",
      ".login-qrcode"
    ];
    const matchedLogin = loginSelectors.filter((sel) => {
      try { return [...document.querySelectorAll(sel)].some(isVisible); } catch { return false; }
    });

    const overlayTexts = [...document.querySelectorAll(
      ".dialog-wrap, .dialog-container, .boss-popup__wrapper, .chat-block-dialog, [role='dialog'], [role='alertdialog'], .toast, .modal"
    )]
      .filter(isVisible)
      .map((el) => clean(el.innerText))
      .filter(Boolean)
      .slice(0, 6);
    const overlay = overlayTexts.join(" | ");
    const headText = clean((document.body?.innerText || "").slice(0, 1200));

    return { url, title, matchedCaptcha, matchedLogin, overlay, headText };
  });

  if (/web\/user\/safe\/verify|verify-slider|security-check/i.test(info.url) || info.matchedCaptcha.length > 0) {
    return {
      kind: "captcha",
      detail: `命中验证码/安全校验元素(${info.matchedCaptcha.join(",") || info.url}) ${info.overlay.slice(0, 120)}`.trim(),
      url: info.url
    };
  }
  if (/安全验证|请完成.{0,8}验证|拖动.{0,10}拼图|滑块验证|操作过于频繁|异常访问/.test(`${info.title} ${info.overlay}`)) {
    return {
      kind: "captcha",
      detail: `命中安全验证/频控提示：${(info.overlay || info.title).slice(0, 160)}`,
      url: info.url
    };
  }
  if (/今日沟通已达上限|沟通人数已达上限|今日沟通次数已用完|沟通已达上限|明日再来/.test(info.overlay)) {
    return {
      kind: "platform_limit",
      detail: `平台今日沟通上限：${info.overlay.slice(0, 160)}`,
      url: info.url
    };
  }
  if (/\/web\/user\/\?ka=header-login/i.test(info.url) || info.matchedLogin.length > 0) {
    return {
      kind: "login",
      detail: `检测到登录/扫码弹窗(${info.matchedLogin.join(",") || info.url})，请人工确认登录态`,
      url: info.url
    };
  }
  return null;
}

export async function readSearchFilterReceipt(page) {
  return page.evaluate(() => {
    const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();
    const city = clean(document.querySelector(".cur-city-label, .city-label, .condition-city-select")?.textContent);
    const queryInput = document.querySelector('input[placeholder*="搜索职位"], input[placeholder*="搜索"]');
    const query = clean(queryInput?.value || "");
    const selected = {};
    for (const group of document.querySelectorAll(".condition-filter-select, .filter-select-dropdown")) {
      const label = clean(group.querySelector(".placeholder-text, .select-label")?.textContent);
      if (!label) continue;
      const actives = [...group.querySelectorAll("li.active, a.active")].map((n) => clean(n.textContent)).filter(Boolean);
      const count = clean(group.querySelector(".select-num")?.textContent);
      if (actives.length || count || group.classList.contains("is-select")) {
        selected[label] = actives.length ? actives : [count || "已选"];
      }
    }
    return {
      url: location.href,
      city,
      query,
      selected,
      salaryFilter: (selected["薪资待遇"] || []).join(" / "),
      experienceFilter: (selected["工作经验"] || []).join(" / "),
      jobTypeFilter: (selected["求职类型"] || []).join(" / ")
    };
  });
}

export function sanitizeSalaryDisplay(rawSalary, filterSalaryFallback = "") {
  const s = String(rawSalary || "").replace(/\s+/g, " ").trim();
  if (!s) return filterSalaryFallback ? `${filterSalaryFallback}（筛选栏）` : "";
  if (/[\uE000-\uF8FF]/.test(s)) {
    return filterSalaryFallback ? `${filterSalaryFallback}（筛选栏/原字加密）` : "(页面加密显示，需看截图/筛选栏)";
  }
  return s;
}
