# 批处理自动化脚本说明（通用版）

所有脚本均自动基于当前仓库路径运行（也支持通过环境变量 `BOSS_HUNTER_DB` 与 `BOSS_HUNTER_FLOW_DIR` 覆盖数据目录），不包含任何本机写死路径。

## 固定数据交接目录：`data/flow/`

| 文件 | 作用 |
|---|---|
| `search-request.json` | 搜索任务（可用 `node bin/boss-cli.mjs build-search ... --write` 一键生成） |
| `search-page-top.png` | 搜索页首屏截图（供视觉核对加密薪资） |
| `page.json` | 抓取到的卡片快照 + 官方筛选栏回读（`filterReceipt`） |
| `search-result.json` | 入库/去重/硬预筛统计 |
| `review-request.json` | 当前页 `shortlisted` 岗位与 DOM 序号映射 |
| `details.json` | 展开后的完整 JD、按钮状态与 Boss 活跃度 |
| `review-sheet.md/.json` | 一次性阅读的整批研判单（按用户画像动态生成风险提示与原文引文核验） |
| `decisions.json` | 人工或 Agent 一次性给出的整批 `approve` / `reject` 决策 |
| `apply-log.json` | 投递过程回执与统计审计日志 |

## 常用离线命令

```powershell
node scripts/automation/review-batch.mjs status   # 查看画像状态、今日随机上限与配额进度
node scripts/automation/selftest.mjs              # 运行跨专业全套离线自测
```
