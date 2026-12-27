# AGENT.md — dsh-zhiku-workspace

## 技术栈
- Node.js ESM（`package.json` `type: module`），TypeScript 类型检查（`tsc -p tsconfig.json`）；无运行时第三方依赖。
- esbuild 单入口构建 CJS 插件壳，`client.js` 为 React external 的前端产物，体积上限 1,572,864 B。
- 测试与验收：`node plugin/scripts/verify.mjs`（单元/契约、client-smoke、interaction-smoke、browser-smoke、check-size）。

## 架构
- `plugin/src/`：知库插件核心。工具入口在 `tools.js` / `contracts.js`，HTTP 面板在 `http.js`；成文主链为 `orchestrator.js` + `editorial.js` + `editorial-prompts.js` + `editorial-selfheal.js` + `model-runner.js`；批量与监听为 `watch.js`；模板/收藏夹/快照分别在 `templates.js`、`collections.js`、`snapshots.js`。
- 数据根：本机 `C:\Users\78221\.dsh\plugin-data\dsh-zhiku\知库\B站笔记\`；`local/model-calls.ndjson` 记录真实模型调用，`local/assessments.json`、`local/watch-state.json` 记录评估与监听状态。
- DSH 会话日志：`C:\Users\78221\.dsh\sessions\<cwd 转义目录>\session-<id>\session.v4.jsonl.zstd`，zstd 压缩 JSONL；本机无 zstd CLI / python zstandard，用 `C:\Program Files\7-Zip\7z.exe x -so <path>` 流式解压后按行 `json.loads`。

## 开发要点
- 模型策略受 `model-policy.js` 保护（评估/成文模型、思考等级、editorial.runtime 属用户专属，Agent 不可写）；`createModelPolicyLease` 对规范化策略取 SHA-256，运行中变更即停。
- `EDITORIAL_MODEL_TIMEOUT` 默认不同路由重发整篇、不降级、不静默切备用；校验重写默认 1 次。
- 字幕引文采用规范化连续子串匹配并回映原文起止秒数。
- `plugin/src/tools.js:139` 明确「每一步都会让宿主重读整段上下文」，`:153-164` `renderJson` 为全量 `JSON.stringify` 无截断；`:2623` `poll` 默认 8 分钟预算。
- `orchestrator.js:1763-1835` 的 `routeResolveCache`(20s)/`materialCache`(15min) 均为内存缓存；`:2650-2695` 仅对 assessment 做 fingerprint 命中。
- 0.14.6 安装（2026-12-27 14:54，commit 8953451）未重启 DSH 进程，宿主内存仍是旧插件实例；精简回执须重启后才生效。

## 约定
- Git Conventional Commits；代码改动与文档/规范变更分开提交；提交前清理临时产物。
- 版本号按 minor（新功能）/ patch（修复打磨）/ major（破坏性）维护，并同步所有声明位置；更新记录与提交时间精确到分且一致。
- 证据导向：结论基于会话日志、账本与源码，不臆测。

## 已知缺口
- `package.json` 的 `version` 为 `0.14.0`，而 `CHANGELOG.md` 最新条目为 `0.14.6`（本机安装未升版本号声明）。
- 插件后台作业队列/异步进度未实现，整批推进仍由 Agent 驱动 `poll`。
- `library.list_notes` 的 `payload.filter` 未生效（传 filter 与无参返回体一致）；Agent 因此在 `run_code` 中先拉全量列表再用 JS `.filter()` 筛选（29.2% 的 run_code 含 `.filter(`）。
- 成文结果无落盘幂等缓存：116 个 bvid 在已有成功 run 的前提下仍被重复发起，涉及 1060 次模型调用 / 25.91M token / 37.84 h。
- 生产 `settings.json` 仍为 `editorial.runtime.concurrency:1`、`fallbackEnabled:true`（与 README 默认 3 / 关闭备用不同），需用户在设置页调整。
- 本次 token/速度审计报告见 `docs/analysis/token-speed-optimization-2026-12-27.md`。
