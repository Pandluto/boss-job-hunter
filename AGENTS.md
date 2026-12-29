# AGENTS.md — 二次开发与 AI 协助修改指南

本仓库为 **零外部依赖** 的 Node.js 22.13+ 项目（使用内置 `node:sqlite` + 原生 `http`）。日常筛选与投递请直接双击 `start-windows.bat` / `start-macos.command` 使用本地网页端（**无聊天上下文雪球，单页成本约 ¥0.07**）；需要改功能、改页面、改筛选规则或适配新网站 DOM 时，推荐直接把本目录交给任意 Coding Agent（Claude Code / Codex / Cursor / Gemini 等）定向修改。

## 首次初始化（分享给新用户时必看）

本仓库默认是**干净空白初始化状态**（`profileConfigured: false`，不含任何个人数据）。如果新用户把自己的简历发给你，请直接：
1. 根据用户的真实专业、学历、届别/年限、目标城市、岗位方向、薪资要求与雷区词，生成配置 JSON 并通过 `node bin/boss-cli.mjs init-profile` 或网页端 **「2. 求职画像与 JD 规则」** 保存；
2. 非技术专业务必保持 `strictOffTargetBlacklist: false`（以免误拦产品/运营/金融等岗位），并按需填写 `customJdRejectKeywords`；
3. 按用户习惯选择 `judgeMode`: `auto` / `deepseek_api`（需 DeepSeek API Key） / `agy_cli`（需本机已登录 `agy` CLI）。

## 模块地图（修改前先看这里）

| 文件 | 职责 |
|---|---|
| `bin/boss-app.mjs` | 本地 HTTP + SSE 服务（仅监听 `127.0.0.1`），把网页操作转发到 `lib/runner.js` 与 `lib/db.js` |
| `views/app.html` | 双击启动后的单页本地网页工作台（一键抓页+终审、勾选投递、画像配置、`history.jsonl` 流水与台账） |
| `lib/runner.js` | 无聊天循环的纯 Node 流水线（调 `ego-browser` 抓页 → 无状态 DeepSeek 初筛 → 展开 JD → 无状态完整 JD 终审 → 自动投递） |
| `lib/rules.js` | 通用跨专业规则引擎（动态学历/年限/届别/自定义雷区词/可选严格黑名单/同公司上限/薪资/活跃度/引文核验/招呼语防幻觉/费率估算） |
| `lib/agy-cli.js` | 可选的本机 `agy` CLI 无工具结构化判单适配器 |
| `scripts/automation/agy-audit-batch.mjs` | 可选的投前全文语义汇总与复审脚本（动态读取用户画像） |
| `lib/db.js` | 本地 SQLite 台账（`data/boss_hunter.sqlite`）、动态城市排序、混投配额、`reserveAttempt`、`uncertain` 锁与 `llm_usage` |
| `lib/history-log.js` | 统一的追加式运行流水 `data/history.jsonl`（记录每次抓取/判单/展开/投递/花费） |
| `lib/boss-codes.js` | 45+ 城市与 BOSS 官方搜索参数字典 |
| `scripts/automation/*.mjs` | 在 `ego-browser` 运行时执行的页面抓取/展开/投递/守卫脚本（`boss-guard.mjs` 统一负责 HITL 验证码门禁） |
| `templates/profiles/*.json` | 7 套跨专业起点模板 |
| `main.js` + `manifest.json` + `views/index.html` | 可选的 PI-Desktop 插件封装 |

## 修改后的必跑验收

```bash
node scripts/automation/selftest.mjs   # 8 套件跨专业离线自测（零网络、零投递）
node scripts/pack-release-zip.mjs      # 重新生成干净的 .piplug 与通用发布 .zip
```

## 安全红线

- **绝不**添加任何验证码识别、滑块破解、登录绕过或私有字区反混淆破解逻辑；遇到风控验证必须调用 `task.handOff()` 交还人工。
- **绝不**把个人简历、API Key 或 `data/` 目录提交进 Git 或打进安装包。
