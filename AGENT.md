# AGENT.md — dsh-zhiku-workspace

## 技术栈
- Node.js ESM（`package.json` `type: module`），TypeScript 类型检查（`tsc -p tsconfig.json`）；无运行时第三方依赖。
- esbuild 单入口构建 CJS 插件壳，`client.js` 为 React external 的前端产物，体积上限 1,572,864 B。
- 测试与验收：`npm run verify`（= `node plugin/scripts/verify.mjs` 6 步 + `npm run typecheck`）；单测入口 `node --test tests/*.test.mjs`（cwd 必须为 `plugin`）。
- 版本声明位置：`package.json`、`package-lock.json`（`version` 与 `packages[""].version`）、`plugin/package.json`（`0.14.7`）、根 `README.md` 徽章与「当前源码/本机构建」行、`plugin/README.md`「当前源码/本机构建」行（`client.js` 内不硬编码版本号）。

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
- 存储布局：笔记正文在 `B站笔记/收藏夹/<favId>/notes/<noteId>.json`（+ 派生 `.md`，`store.js:911` 按内容比对重写）；版本历史在 `B站笔记/notes/.versions/<noteId>/v*.json`（`reason` 全为 `overwrite`）；字幕侧车在 `B站笔记/notes/<noteId>.transcript.json`；索引在 `知库/kb.json`（`store.js:524-543` 整文件写，`:532 readKbMarkers` 再全量解析一次）；快照在 `B站笔记/snapshots/<bvid>/p1/<时间戳>/`。
- 快照指纹：`snapshots.js:510-520` 把 `capturedAt` 放进 `contentHash`（第 514 行），导致同内容重抓必然判为变更；`orchestrator.js:3064-3085` 的复用键只认「笔记自身是否已带 snapshot 引用」；`snapshots.js:1985-1986` 对含视频的 capture 保留原片、重复原片永不回收，`pruneSnapshots` 仅 `http.js:2567` 手动触发。
- 评估指纹：`orchestrator.js:2639-2649` 的 `materialHash` 含顺序敏感的 `danmaku.map(text)`/`comments.map(text)`，`:2650-2659` 再叠加 `provider/model`；`:2661-2664` 只有 `not_worthy`/`insufficient` 短路，`included` 不短路。
- 并发与锁：`orchestrator.js:4450-4475` editorial 路径不持全局锁（仅 `inFlightEditorial` 同 BVID 去重），`:4477-4494` legacy 路径把整条流水线包进 `runSerialized` 全局锁（`:1749-1761`）；`:4386 editorialSettingsActive` 为 false 时并发设置完全失效。
- ASR（0.14.7 已加缓存层）：`transcribeViaHostSpeech` 支持 `cacheDir`（编排传 `local/asr-cache`），按 `provider+kind+language+chunkSeconds+PCM sha256` 存 `transcript.json` 与逐块 `chunk-i.json` 原子 checkpoint；允许静音块空串文本，末尾 `rows.length===0` 才判 `ASR_EMPTY`；命中仍返回完整 `subtitles` 由笔记提交处写侧车（侧车仍只在提交成功时写 `notes/<noteId>.transcript.json`）。

## 约定
- Git Conventional Commits；代码改动与文档/规范变更分开提交；提交前清理临时产物。
- 版本号按 minor（新功能）/ patch（修复打磨）/ major（破坏性）维护，并同步所有声明位置；更新记录与提交时间精确到分且一致。
- 证据导向：结论基于会话日志、账本与源码，不臆测。

## 已知缺口
- ~~根 `package.json` `version` 为 `0.14.0`~~ 已修复（先对齐 `0.14.6` 提交 `047a59e`，0.14.7 已同步全部声明位置）。
- 插件后台作业队列/异步进度未实现，整批推进仍由 Agent 驱动 `poll`。
- `library.list_notes` 的 `payload.filter` 未生效：`http.js:1284` 只接受 `isPlainObject(payload.filter)`（Agent 传字符串被静默丢弃），`store.js:855-885 listNotes` 只支持 template/demo/pending/query/collectionId，**无 bvid 过滤**；`collectionId` 是生效的。工具描述 `tools.js:2681` 未说明 filter 类型。
- 成文结果无落盘幂等缓存：116 个 bvid 在已有成功 run 的前提下仍被重复发起，涉及 1060 次模型调用 / 25.91M token / 37.84 h；冗余成功调用 377 次 / 15.84M token / 7.21 h。
- 生产 `settings.json` 仍为 `editorial.runtime.concurrency:1`、`fallbackEnabled:true`（与 README 默认 3 / 关闭备用不同），需用户在设置页调整。
- **上下文口径（易错）**：进入模型上下文的工具返回只有 `tool/result` 6.42 MB；`tool/ptc-dispatch` 的 76.0 MB 是 run_code 沙箱内子调用日志，仅 8.4% 被 Agent 用 `inspect(JSON.stringify(x).slice(0,N))` 取出。宿主对超过约 24,847 字符的返回做 spill 截断（512 次、丢弃 235.9 MB、落盘 511 文件 269.8 MB、二次读取 0 次，截断文本为头尾拼接的非法 JSON）。
- **宿主缓存 TTL 存在性已分层验证**（同一 `qwenwork/flash` 内间隔 10–33 s 全命中、≥752 s 全整段重付），精确值由间隔推断大致在 300–750 s（未见宿主配置）；`run` 均 275.9 s / `poll` 均 581.5 s 的阻塞越过 TTL 会让下一步整段上下文按 input 全价重付（实测 30 步 `cacheRead=0` / 3.82M 未缓存 input）。
- **静态上下文主体是系统提示**（190–199 KB/步，其中 run_code SDK 文档 147,968 B = 76.8%，85.5% 与知库无关；`request/header.tools` 仅 9,831 B），每步固定基数 59.0K token = 宿主 token 的 33.8%。
- 子代理 worker 固定开销：31 个 worker / 1,063 步 / 124.9M token，其中 62.2M 是同一份静态上下文的重复重读；20/31 个 worker 静态占比 ≥84%。
- openviking 记忆注入 311 次 / 4.12 MB，其中 `user/message` 注入留存约 23.75M token（cacheRead 6.13%），单块 9,003 B 重复出现 42 次。
- 宿主账号级限流：DevEco `UserSessionLimitExceeded`（429/403）7 次，与 31 个并行 worker 高峰重合；重试忽略 `providerRetryAfterMs: 60000`（1.2–1.4 s 后即重试再 429）。
- compaction 净收益为正（每次把每步 cacheRead 降约 250K token），当前每 391 步一次，建议改为按 cacheRead 阈值触发；`compaction/prune` 59 次已省 195,538 token。
- 本次 token/速度审计报告（**v2.1**，含 17 项源码改动清单与复核修正）见 `docs/analysis/token-speed-optimization-2026-12-27.md`；可执行实施清单（S0–S5，**已按方案评审修订为 v2.1**）见 `docs/analysis/optimization-plan-2026-12-27.md`。实施进度：Stage 1（`0.14.7`，commit `af5e929`）已完成 S0 脚本（A6/A7/B0）+ S1（B1–B4）+ S2（C1–C4）并提前接入 E4 ASR 缓存层；S3/S4 其余编排/S5-A 在后续阶段实施。所有代码均未装进生产 `desktop` profile、未重启 DSH（仍需用户按 `docs/analysis/s0-user-runbook-2026-12-27.md` 在维护窗口操作）。
- **v2.1 评审关键结论**：上下文 `tool/result` 是 Agent 的 `util.inspect` 输出（中位 1,272 B，超 spill 阈值的仅占 7.3%），因此「插件返回瘦身」直接省上下文 token 的上限有限（估 15–40M cacheRead），总 token 降幅主要来自减少步数与 `inspect` 次数。实施缓存短路必须穿透 `forceRetry`/`forceRefresh`/显式 run、保留 `provider/model` 维度、`materialHash` 用完整去重集合哈希，改哈希算法需灰度迁移避免存量缓存一次性失效。

## 0.14.7 实施要点与踩坑沉淀（2026-12-28 00:03）

- **缓存与指纹策略收口在 `plugin/src/editorial-cache-policy.js`**：`computeEditorialCacheFingerprints`（v2 完整去重排序集合哈希，legacy 用 `sha256(JSON.stringify(...))` 而非 `hashObject` 的 canonicalJson 以逐字节复现旧指纹）、`wantsRerunForEditorial`（C2 穿透唯一判据）、C4 闸门读写（`local/bvid-attempt-gate.json`，损坏拒绝覆盖返回告警码）。
- **C2 调用方约定**：`orchestrator.run` 默认 `explicitRunRerun:true`（兼容直接调用方旧行为）；`bili_notes.run` 工具默认传 `explicitRunRerun:true`（可传 false）；`watch.js` 固定传 `explicitRunRerun:false, trigger:watch` 与可选 `forceRetry:true`，**不传** `poll` 的 `refresh`（后者仅表示重读收藏夹列表）。`included` 短路在 C4 闸门之前，闸门的 `forceRetry:true` 才穿透。C1 读时迁移对所有查找生效（含显式 run，防旧负面记录重算）。
- **B1 哈希教训**：原始 `page.html` 在 58/58 对快照中 sha256 全变、`meta.json` 带 `htmlSecurity`/`fetchedAt`、`files[name]` 是 `{bytes,sha256}` 对象。v2 `contentHash` 只走 `computeNormalizedContentHashV2`（字幕 provenance+lines、热评 items、解压弹幕 sha256、原片 sha256、meta 四字段），旧 v1 目录用 `computeStoredContentHashV2` 重算同口径哈希比较，不改旧文件。B2 `probeHash` 忽略点赞数、按 `settings.hotCommentsLimit` 拉热评并与落盘共用 `normalizeProbeHotItems`。
- **B4 清理安全**：`store.listNotes()` 返回的 kb 摘要**不含 `snapshot` 字段**，做引用保护必须读完整 note（`collectReferencedCaptureNotes` 任一读取失败返回 null 拒绝清理）。后台清理 `scheduleDuplicateCapturePrune` 的节流状态文件读取用 `safeJsonRead` 返回的 **`.data`**（不是 `.value`）。
- **时钟函数约定**：`orchestrator.js` 内 `now` 是函数（用 `isoOf(now)` 或 `now()` 取值），直接把 `now` 传给 `Date`/`incrementAttemptGate` 会触发 `Invalid time value`。
- **工具 schema 注意事项**：`editorialTierOf` 在 `synthesis.enabled:false` 时强制返回 `basic`（测试想测 community 材料哈希须开 synthesis）；`editorial-store.js` 迁移冲突合并保留源记录 `id/createdAt/updatedAt` 并继承目标 `noteId`（既有测试契约）；E1 不用 `sources.dedupeNoise` 处理证据包（丢 `id/time` 且截断）。
- **S0/B0 实测校准结论**：290 个重复 run 事件中 97.24%（282 次）发生在首篇笔记落盘前（成文失败重试），仅 8 次在已有笔记后；R6 两批发生在账本首行之前 12–16h，不在账本窗口内。故 B2 预估覆盖 75%–92%，C2 单独收益约 0.3–2.5M token（8–14M 仅作含 C4 的包络上限），前笔记重试大头靠 B2 + 0.14.6 超时死信激活 + S4 E3 校验修复。A7 22:12 快照 `tool/result` 差 1 条 507 B（`14:31:46.656Z` 迟到记录）已如实记录。
- **本机工具环境新坑**：① Bash 工具每次调用 cwd 重置为工作区根，跑插件测试必须 `cd "<绝对路径>/plugin"`；② `... | tail` 会把前面命令非零退出码洗成 0，须重定向落盘后立即取 `code=$?` 再 grep 汇总；③ 后台 Bash 任务即使 `verify exit=0` 也可能收到 `status: failed` 通知，必须以落盘日志 `verify: 6/6 全绿` 与显式退出码为准。删临时文件用 Node `fs.rmSync`（`rm` shim 损坏）。`npm pack` + 纯 JS ustar 解包比 `npm install` 快且零网络（避免 optionalDependencies 原生包下载），A6 脚本已内置临时根路径隔离断言。
