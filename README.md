# BOSS Job Hunter · 跨专业通用求职筛选助手（v1.0.0）

一款面向**任意专业、任意行业、在校/应届/社招通用**的 BOSS 直聘本地智能筛选与辅助投递工具（支持 **PI-Desktop 插件** 与 **独立命令行 CLI** 双模式）。

> **核心理念**：不写死任何单一专业或个人简历——每个人都可以用自己的简历、学历、届别/年限、目标城市、薪资口径、正式/实习偏好、自定义 JD 必看条件与雷区关键词来驱动整套筛选与批量投递流水线；同时坚持 **Human-in-the-Loop（人在回路）**、本地 SQLite 去重防重投、引文逐字防幻觉与遇验证码立刻停手交还人工。

---

## 功能亮点

- **全专业 / 全阶段通用**：内置 7 套跨行业起点模板（通用空白、计算机/AI、金融/财务/审计、市场/品牌/运营、设计/视觉/影视、机械/电子/制造、社招通用），动态适配大专/本科/硕士/博士学历与应届/社招年限门槛。
- **自定义 JD 需求与岗位选项**：
  - 自定义目标城市优先级（支持 45+ 城市官方搜索链接一键生成）
  - 自定义投递模式：`formal_only`（仅正式/校招/社招）、`intern_only`（仅实习）、`mix`（任意比例混投，如 `6:4`、`8:2`）
  - 自定义 **JD 必看加分条件**（`customJdMustHave`）与 **硬排除雷区词**（`customJdRejectKeywords`）
  - 自定义薪资区间（含分城市覆写）、猎头/外包开关、Boss 最低活跃度与招呼语风格
- **本地 SQLite 去重 + 批量 AI 研判**：
  - 整页抓取 → 规则硬预筛 → AI 一次批量研判 25 条（约 3~5 分钱/页）→ 自动记录每日 RMB 开销账本
  - 强制输出 `jd_quote` + `resume_quote` 原文摘录并自动逐字核验，招呼语自动防幻觉检查（禁止编造数字/联系方式/入职承诺）
- **防风控与可靠性守卫**：
  - 每日随机硬上限（默认 `40~60` 每日首启抽签并当日锁定）+ 随机停顿间隔 + 每 10 岗长休
  - 搜索/展开/投递全流程接入统一 HITL 门禁（`boss-guard.mjs`），遇到滑块/验证码/掉登录/平台上限立刻 `handOff()` 交还人工并熔断，**绝不绕过验证码**
  - 发前预占名额（`reserveAttempt`）+ 无回执锁定 `uncertain` 防重发 + 连续 3 笔 `uncertain` 自动熔断

---

## 环境要求

- **Node.js 22.13+**（内置 `node:sqlite`，零外部 npm 依赖，无需 `npm install`）
- **浏览器执行环境**：[ego-browser](https://github.com/ego-browser)（用于复用你本人已登录的 BOSS 直聘会话；仅做批量判单/台账管理时无需浏览器）
- **AI 判单模型（二选一）**：
  - 在 **PI-Desktop** 中直接复用已配置的任意模型，或填入 DeepSeek API Key；
  - 命令行模式配置系统环境变量 `DEEPSEEK_API_KEY`（默认使用 `deepseek-flash`，便宜且快）。

---

## 快速上手（3 分钟）

> **一键下载**：前往本仓库 [Releases 页面](https://github.com/Pandluto/boss-job-hunter/releases) 直接下载：
> - **`pandluto.boss-job-hunter-1.0.0.piplug`** — 给 **PI-Desktop** 用户直接导入安装
> - **`boss-job-hunter-v1.0.0-universal.zip`** — 完整源码 + 7 套行业模板 + CLI + `.piplug` 安装包，解压即用

### 方式 A：在 PI-Desktop 中安装插件（推荐，有图形界面）

1. 打开 **PI-Desktop** → 插件管理 → **导入本地插件（`.piplug`）** → 选择下载好的 `pandluto.boss-job-hunter-1.0.0.piplug`（或克隆仓库后直接加载本地目录作为开发插件）。
2. 在命令面板运行 **「BOSS 岗位筛选助手：打开控制台」**。
3. 切到 **「求职画像与 JD 规则（任意专业）」** 页签：
   - 下拉选一个最接近你专业的模板点 **「载入该模板」**（或直接手填）；
   - 把 **「简历核心摘要」** 替换成你自己的真实学校/专业/经历/技能；
   - 按你的要求改好目标城市、岗位方向、JD 必看项、雷区关键词、薪资区间与投递模式，点击 **「保存画像与规则」**。
4. 切到 **「搜索构建与风控设置」** 配置好模型（或直接用 PI-Desktop 已配模型），即可在对话里对 PIAgent 说：
   > 「用 boss_hunter 插件按我刚保存的求职画像，帮我搜一页上海财务分析岗，批量判单、展开 JD 给我看研判单，再投递最匹配的岗位。」

### 方式 B：独立命令行使用（任意专业示例）

```powershell
# 1. 查看内置行业模板
node bin/boss-cli.mjs list-templates

# 2. 示例 ①：金融硕士·仅投正式岗（从本地简历文本导入）
node bin/boss-cli.mjs init-profile `
  --template finance-accounting `
  --edu 硕士 --cohort 27 --mode formal_only `
  --cities "北京,上海,深圳" `
  --tracks "财务分析/FP&A,审计/税务,商业分析" `
  --reject "电销,保险代理人,地推,无责底薪" `
  --min-k 10 --max-k 25 `
  --resume .\my_resume.txt

# 2. 示例 ②：机械/嵌入式本科·苏州/上海正式岗
node bin/boss-cli.mjs init-profile `
  --template engineering-hardware `
  --edu 本科 --cohort 27 --mode formal_only `
  --cities "苏州,上海,杭州" `
  --tracks "机械结构设计,嵌入式软件" `
  --reject "夜班,倒班,普工,外包" `
  --summary "2027届机械工程本科，熟练 SolidWorks/AutoCAD/ANSYS，参加过智能车竞赛并有汽车零部件结构设计实习经历。"

# 2. 示例 ③：3 年经验社招（自动关闭届别拦截、放宽年限）
node bin/boss-cli.mjs init-profile `
  --template experienced-general `
  --status experienced --edu 本科 --years 3 --mode formal_only `
  --cities "上海,杭州" `
  --tracks "B端产品经理,商业化产品" `
  --min-k 18 --max-k 35 `
  --summary "3年SaaS产品经理经验，独立负责过CRM与计费中台从0到1上线..."

# 3. 一键生成官方 BOSS 搜索任务（支持 45+ 城市，无需手拼 URL 编码）
node bin/boss-cli.mjs build-search --city 上海 --query "财务分析" --exp "在校/应届" --salary "10-20K" --write

# 4. 走标准批处理流水线（需先在 ego-browser 中登录 BOSS 直聘）
ego-browser nodejs -e "await import('file:///你的路径/scripts/automation/search.mjs')"
node bin/boss-cli.mjs judge --limit 25
node scripts/automation/review-batch.mjs prepare
ego-browser nodejs -e "await import('file:///你的路径/scripts/automation/inspect-batch.mjs')"
node scripts/automation/review-batch.mjs sheet
# 通读 data/flow/review-sheet.md 后写好 data/flow/decisions.json
ego-browser nodejs -e "await import('file:///你的路径/scripts/automation/apply-batch.mjs')"
ego-browser nodejs -e "await import('file:///你的路径/scripts/automation/finish.mjs')"

# 5. 导出当日投递日报 Markdown
node bin/boss-cli.mjs export > daily-report.md
```

---

## 离线自测与重新打包

```powershell
# 运行全套多专业离线自测（只在系统临时目录操作，不联网不投递）
node scripts/automation/selftest.mjs

# 打包干净的 PI-Desktop .piplug 安装包（未压缩 store-only，自动排除 data/ 与密钥）
node scripts/pack-piplug.mjs

# 打包可发给别人的完整分发压缩包（含源码、模板与 .piplug 安装包）
node scripts/pack-release-zip.mjs
```

---

## 隐私与合规声明

- 所有求职画像、岗位数据、SQLite 台账均仅保存在用户本机，不会上传至任何第三方服务器（仅在用户主动触发 AI 判单时将脱敏后的职位文本与用户简历摘要发送给用户自己配置的模型接口）。
- 本工具内置 PII 脱敏与防风控限速，**不包含任何验证码识别、滑块破解或反爬绕过代码**；遇到任何平台校验时立刻停止并将页面交还用户本人处理。请合理控制每日投递频率，遵守目标平台用户协议。
