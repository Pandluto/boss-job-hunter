# BOSS Job Hunter · 跨专业通用本地求职工作台（v1.2.0）

一款面向**任意专业、任意行业、在校/应届/社招通用**的 BOSS 直聘本地一键筛选与辅助投递工具。

- **干净默认初始化，发给别人开箱即配**：安装包**不含任何个人简历、API Key 或历史投递数据**；首次打开会自动弹出「2. 求职画像与 JD 规则」初始化页，内置 7 套跨专业起点模板（空白 / 计算机AI / 金融财务审计 / 市场运营产品 / 设计传媒 / 机械硬件 / 社招通用），按自己行业填一遍保存即可用。
- **双击启动本地网页端**：全程零命令行、无需聊天 AI 敲命令适配 `ego-browser`，非技术专业也能 3 分钟上手。
- **双 AI 引擎可选（省钱稳定）**：默认 **`auto` 模式**——填写 DeepSeek API Key 时走无状态 `deepseek-flash` 批量接口（**单页约 ¥0.07**）；如本机已安装并登录 **`agy` CLI**，也可零 API Key 直接切到 `agy_cli` 模式。
- **防重复打扰 + 防风控升级**：内置**同公司最多投递上限**（默认 `maxPerCompany = 2`，可改 `0` 不限）、**顶部筛选下拉层遮挡自动解除**、可选**严格研发防坑黑名单开关**（默认关闭以免误伤非技术专业）、`data/history.jsonl` 统一流水与 SQLite 台账。
- **代码简洁易二开**：想改筛选规则、加新模板或微调界面，直接把项目文件夹交给任意 Coding Agent（Claude / Codex / Cursor / Gemini 等）按 `AGENTS.md` 定向修改即可；也可以直接对 AI 说「按我的简历帮我初始化配置」。

---

## 一键下载与启动（推荐方式）

解压 **`boss-job-hunter-v1.2.0-universal.zip`**（或 `git clone` 本仓库）：

1. **前置准备**：
   - 安装 [Node.js 22.13+](https://nodejs.org/)（内置 `node:sqlite`，**无需 `npm install`**）
   - 安装并登录 [ego-browser](https://github.com/ego-browser)（在浏览器里正常登录你的 BOSS 直聘账号）
   - 准备一个 [DeepSeek API Key](https://platform.deepseek.com/)（也可配置为系统环境变量 `DEEPSEEK_API_KEY`）
2. **双击启动**：
   - **Windows**：直接双击根目录 **`start-windows.bat`**
   - **macOS**：直接双击根目录 **`start-macos.command`**
   - （或命令行执行 `node bin/boss-app.mjs`）
   - 浏览器会自动打开 **`http://127.0.0.1:3847`**（仅监听本机，安全不暴露局域网）。
3. **3 步跑通全流程**：
   - **配置一次画像**：切到 **「2. 求职画像与 JD 规则」**，任选 7 套跨专业模板（空白 / 计算机AI / 金融财务审计 / 市场运营产品 / 设计传媒 / 机械硬件 / 社招通用），粘贴你自己的简历摘要、目标城市、岗位方向、自定义 JD 必看条件与雷区关键词，保存。
   - **填一次 API Key**：切到 **「3. 历史台账、JSONL 流水与设置」** 填入 DeepSeek Key（仅保存在本机 `data/local-secrets.json`，绝不上传）。
   - **一键筛选 + 勾选投递**：回到 **「1. 一键筛岗与投递」**，选城市、填岗位词、点 **「一键抓取 + AI 筛选」** → 后台自动抓页、去重预筛、礼貌展开完整 JD 并用无状态 DeepSeek-flash 终审剔除隐藏社招/错届/雷区 → 你扫一眼勾选列表，点 **「开始自动投递」** 即可。

---

## 为什么这套方案省钱又好用？

| 对比维度 | 旧方式（聊天 Agent 手敲命令行） | 本工作台（v1.2.0 本地一键网页端） |
|---|---|---|
| 上手门槛 | 要懂终端，或靠 AI 现写命令踩引号坑 | **双击 `start-windows.bat` 打开网页自动引导初始化** |
| 单日 50 岗 AI 费用 | 300+ 轮对话雪球上下文，容易烧 **¥7~10/天** | DeepSeek 无状态批处理 **约 ¥0.35~0.80/天**，或本机 `agy_cli` |
| 数据记录 | 零散临时文件不好查 | 统一 **`data/history.jsonl`** 流水 + SQLite 台账 |
| 风控与防重投 | 易漏检或重复点 | 同公司上限（默认 2 次）+ 每日随机上限 + 随机延时 + `boss-guard` 遇验证码立刻 `handOff()` + `uncertain` 锁 + 下拉遮挡自动解除 |

---

## 面向任意专业 / 自定义 JD 的核心能力

- **动态学历与经验门槛**：支持 `大专 / 本科 / 硕士 / 博士 / 不限`，硕士不会误拦「硕士及以上」、社招 3 年不会误拦「3-5年」且自动关闭校招届别冲突。
- **自定义岗位选项**：支持 **仅投正式全职/校招**、**仅投实习**、或 **自定义比例混投**（如 `6:4`、`7:3`）；支持按用户自定义 `citiesPriority` 动态排序；内置 45+ 城市官方 BOSS 搜索参数。
- **自定义 JD 规则**：自由填写 **JD 必看加分条件**（`customJdMustHave`）与 **硬排除雷区词**（`customJdRejectKeywords`，如电销/夜班/单休/出差/外包等）。
- **引文核验与防幻觉**：AI 判单强制输出 `jd_quote` + `resume_quote` 并逐字核验，招呼语禁止编造未在简历中出现的数字、联系方式或入职承诺。

---

## 也支持 PI-Desktop 插件与纯 CLI 模式

- **PI-Desktop 插件**：可在安装包 `installer/` 目录找到 `pandluto.boss-job-hunter-1.2.0.piplug` 导入 PI-Desktop 使用。
- **可选投前语义复审（AGY CLI）**：`node scripts/automation/agy-audit-batch.mjs`（加 `--dry-run` 仅导出汇总 `data/flow/agy-audit-bundle.md`）。
- **纯命令行 CLI**：`node bin/boss-cli.mjs list-templates` / `init-profile` / `build-search` / `judge` / `stats` / `export`。
- **离线自测与重新打包**：
  ```bash
  node scripts/automation/selftest.mjs   # 9 套件多专业离线自测（不联网不投递）
  node scripts/pack-release-zip.mjs      # 重新生成 .piplug 与通用发布 .zip
  ```

---

## 隐私与合规声明

- 所有简历画像、SQLite 台账、`history.jsonl` 流水及本地密钥均仅保存在你的电脑 `data/` 目录内（已被 `.gitignore` 与打包脚本严格排除）。
- 本项目**不包含任何验证码识别、滑块破解或反爬绕过代码**；遇到滑块/安全验证/掉登录/平台上限会立即停止并将浏览器交还你本人处理。请合理设置每日投递上限，遵守平台规则。
