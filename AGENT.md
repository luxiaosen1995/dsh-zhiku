# AGENT.md — dsh-zhiku-workspace

## 技术栈
- Node.js ESM（`package.json` `type: module`），TypeScript 类型检查（`tsc -p tsconfig.json`）；无运行时第三方依赖。
- esbuild 单入口构建 CJS 插件壳，`client.js` 为 React external 的前端产物，体积上限 1,572,864 B。
- 测试与验收：`npm run verify`（= `node plugin/scripts/verify.mjs` 6 步 + `npm run typecheck`）；单测入口 `node --test tests/*.test.mjs`（cwd 必须为 `plugin`）。
- 版本声明位置：`package.json`、`package-lock.json`（`version` 与 `packages[""].version`）、`plugin/package.json`（`0.16.1`）、根 `README.md` 徽章与「当前源码/本机构建」行、`plugin/README.md`「当前源码/本机构建」行（`client.js` 内不硬编码版本号）。

## 架构
- `plugin/src/`：知库插件核心。工具入口在 `tools.js` / `contracts.js`，HTTP 面板在 `http.js`；成文主链为 `orchestrator.js` + `editorial.js` + `editorial-prompts.js` + `editorial-selfheal.js` + `model-runner.js`；轮询与监听为 `watch.js`，单进程异步批量作业队列为 `job-queue.js`；模板/收藏夹/快照分别在 `templates.js`、`collections.js`、`snapshots.js`。
- 数据根：本机 `C:\Users\78221\.dsh\plugin-data\dsh-zhiku\知库\B站笔记\`；`local/model-calls.ndjson` 记录真实模型调用，`local/assessments.json`、`local/watch-state.json` 记录评估与监听状态。
- DSH 会话日志：`C:\Users\78221\.dsh\sessions\<cwd 转义目录>\session-<id>\session.v4.jsonl.zstd`，zstd 压缩 JSONL；本机无 zstd CLI / python zstandard，用 `C:\Program Files\7-Zip\7z.exe x -so <path>` 流式解压后按行 `json.loads`。

## 开发要点
- 模型策略受 `model-policy.js` 保护（评估/成文模型、思考等级、editorial.runtime 属用户专属，Agent 不可写）；`createModelPolicyLease` 对规范化策略取 SHA-256，运行中变更即停。
- `EDITORIAL_MODEL_TIMEOUT` 默认不同路由重发整篇、不降级、不静默切备用；校验重写默认 1 次。
- 字幕引文采用规范化连续子串匹配并回映原文起止秒数。
- `plugin/src/tools.js` 中 `renderJson` 超过 20,000 字符预算时输出可解析 JSON 摘要（保证低于 ~24,847 spill 线）；`poll` `action:"cycle"` 默认预算为 **180,000 ms（3 分钟，低于宿主提示词缓存 ~300s TTL 下界）**，大批量走后台队列（`plan_batch`/`start_batch`/`get_progress`/`get_result`/`cancel_batch`/`advance_batch`）。
- `orchestrator.js:1763-1835` 的 `routeResolveCache`(20s)/`materialCache`(15min) 均为内存缓存；`:2650-2695` 仅对 assessment 做 fingerprint 命中。
- 0.14.6 安装（2026-12-27 14:54，commit 8953451）未重启 DSH 进程，宿主内存仍是旧插件实例；精简回执须重启后才生效。
- 存储布局：笔记正文在 `B站笔记/收藏夹/<favId>/notes/<noteId>.json`（+ 派生 `.md`，`store.js:911` 按内容比对重写）；版本历史在 `B站笔记/notes/.versions/<noteId>/v*.json`（`reason` 全为 `overwrite`）；字幕侧车在 `B站笔记/notes/<noteId>.transcript.json`；索引在 `知库/kb.json`（`store.js:524-543` 整文件写，`:532 readKbMarkers` 再全量解析一次）；快照在 `B站笔记/snapshots/<bvid>/p1/<时间戳>/`。
- 快照指纹（`0.14.7` 起）：`contentHash` 为 `hashVersion:2`（只含实质证据，剥离 `capturedAt`/动态 HTML/meta 字段，旧 v1 目录双读比对）；`snapshot-collect.js` 支持轻量探测复用（`probeHash` 一致且 TTL 内不重下视频，`refresh` 穿透）与低频重复 capture 清理（`autoPruneDuplicates`）。
- 评估指纹与缓存（`0.14.7` 起）：`materialHash` 用完整去重排序集合 + `provider/model`/`tier`/`threshold`/`templateHash` 指纹并支持旧记录读时迁移；`included` 在 `!wantsRerun` 且 `store.existsNote` 时短路复用（显式 `run` 默认穿透），`watch`/队列传 `explicitRunRerun:false`。
- 并发与锁：`orchestrator.js:4450-4475` editorial 路径不持全局锁（仅 `inFlightEditorial` 同 BVID 去重），`:4477-4494` legacy 路径把整条流水线包进 `runSerialized` 全局锁（`:1749-1761`）；`:4386 editorialSettingsActive` 为 false 时并发设置完全失效。
- ASR（0.14.7 已加缓存层）：`transcribeViaHostSpeech` 支持 `cacheDir`（编排传 `local/asr-cache`），按 `provider+kind+language+chunkSeconds+PCM sha256` 存 `transcript.json` 与逐块 `chunk-i.json` 原子 checkpoint；允许静音块空串文本，末尾 `rows.length===0` 才判 `ASR_EMPTY`；命中仍返回完整 `subtitles` 由笔记提交处写侧车（侧车仍只在提交成功时写 `notes/<noteId>.transcript.json`）。

## 约定
- Git Conventional Commits；代码改动与文档/规范变更分开提交；提交前清理临时产物。
- 版本号按 minor（新功能）/ patch（修复打磨）/ major（破坏性）维护，并同步所有声明位置；更新记录与提交时间精确到分且一致。
- 证据导向：结论基于会话日志、账本与源码，不臆测。

## 已知缺口
- ~~根 `package.json` `version` 为 `0.14.0`~~ 已修复（先对齐 `0.14.6` 提交 `047a59e`，0.14.7 已同步全部声明位置）。
- ~~插件后台作业队列/异步进度未实现~~ 已在 `0.16.0`（F1）落地 `job-queue.js` 与 `bili_notes.poll` 批量动作（单进程内队列，不做跨进程文件锁，不与 Redis/BullMQ 混用）。
- ~~`library.list_notes` 字符串 `filter` 与 bvid 过滤未生效~~ 已在 `0.15.0`（D2/D8）修复（Agent 路径默认 50 条游标分页与摘要投影，面板路径形状不变）。
- 成文缓存短路已在 `0.14.7` 落地（C1/C2/C4），前笔记重试大头由 B2 快照复用 + 0.14.6 超时死信 + E3 引文修复协同降低（B0 实证 97.24% 重复 run 发生在首篇笔记落盘前）。
- 生产 `settings.json` 仍为 `editorial.runtime.concurrency:1`、`fallbackEnabled:true`（与 README 默认 3 / 关闭备用不同），需用户在设置页调整。
- **上下文口径（易错）**：进入模型上下文的工具返回只有 `tool/result` 6.42 MB；`tool/ptc-dispatch` 的 76.0 MB 是 run_code 沙箱内子调用日志，仅 8.4% 被 Agent 用 `inspect(JSON.stringify(x).slice(0,N))` 取出。宿主对超过约 24,847 字符的返回做 spill 截断（512 次、丢弃 235.9 MB、落盘 511 文件 269.8 MB、二次读取 0 次，截断文本为头尾拼接的非法 JSON）。
- **宿主缓存 TTL 存在性已分层验证**（同一 `qwenwork/flash` 内间隔 10–33 s 全命中、≥752 s 全整段重付），精确值由间隔推断大致在 300–750 s（未见宿主配置）；`run` 均 275.9 s / `poll` 均 581.5 s 的阻塞越过 TTL 会让下一步整段上下文按 input 全价重付（实测 30 步 `cacheRead=0` / 3.82M 未缓存 input）。
- **静态上下文主体是系统提示**（190–199 KB/步，其中 run_code SDK 文档 147,968 B = 76.8%，85.5% 与知库无关；`request/header.tools` 仅 9,831 B），每步固定基数 59.0K token = 宿主 token 的 33.8%。
- 子代理 worker 固定开销：31 个 worker / 1,063 步 / 124.9M token，其中 62.2M 是同一份静态上下文的重复重读；20/31 个 worker 静态占比 ≥84%。
- openviking 记忆注入 311 次 / 4.12 MB，其中 `user/message` 注入留存约 23.75M token（cacheRead 6.13%），单块 9,003 B 重复出现 42 次。
- 宿主账号级限流：DevEco `UserSessionLimitExceeded`（429/403）7 次，与 31 个并行 worker 高峰重合；重试忽略 `providerRetryAfterMs: 60000`（1.2–1.4 s 后即重试再 429）。注：插件侧 F2（`max(本地退避, providerRetryAfterMs)`，300s 内完整服从）已在 `0.16.0` 修复；宿主 `llm/retry` 层仍属外部依赖 F6b（见 `docs/analysis/external-optimization-requests-2026-12-27.md`）。
- compaction 净收益为正（每次把每步 cacheRead 降约 250K token），当前每 391 步一次，建议改为按 cacheRead 阈值触发；`compaction/prune` 59 次已省 195,538 token。
- 本次 token/速度审计报告（**v2.1**，含 17 项源码改动清单与复核修正）见 `docs/analysis/token-speed-optimization-2026-12-27.md`；可执行实施清单（S0–S5，**已按方案评审修订为 v2.1**）见 `docs/analysis/optimization-plan-2026-12-27.md`。实施进度：Stage 1（`0.14.7`，commit `af5e929`）完成 S0 脚本+S1+S2 与 E4 缓存层；Stage 2（`0.15.0`，commit `4b29680`）完成 S3（D1–D9）+ E5 语义设置门禁；Stage 3（`0.15.1`，commit `a3ffd87`）完成 S4（E1 安全子集、E2 分块 checkpoint、E3 模糊对齐与局部重试，E4/E5 已提前落地）；Stage 4（`0.16.0`，commit `6b52a8a`）完成 S5-A（F1 持久化异步作业队列与确定性批量计划、F2 Retry-After 退避），至此 v2.1 清单内插件侧 S0–S5-A 代码交付全部闭环（F3–F6 外部需求单已产出）；随后 `0.16.1`（commit `0ab69fd`，2026-12-28 02:20）修复 0.16.0 独立审计发现的全部缺陷（engines 兼容 DSH 0.4.0-rc.1、崩溃遗留 job 首动作前队列初始化、F2 超窗软失败、N3 严格解析、批次预算优雅停止/可续跑、`autoStart:false` 持久化、`plan_batch` 的 `limit`/`inFlightJobIds`、dryRun refresh 警告文案），全量验证 935/935 与隔离实机复测通过。所有代码均未装进生产 `desktop` profile、未重启 DSH（仍需用户按 `docs/analysis/s0-user-runbook-2026-12-27.md` 在维护窗口安装最终 tgz 并完全退出重开 DSH）。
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

## 0.15.0 返回契约要点（S3 + E5）

- **Agent 与面板路径隔离**：`tools.js` 的 `library` 对 `list_notes`/`bootstrap`/`refresh` 自动注入 `payload.agentView = true`；`http.js` `dispatchAction` 仅在 `payload.agentView === true` 时走分页 / 最小 `buildAgentBootstrap()`（不跑 `mirrorCollectionIndex`、不写盘）。未传 `agentView` 的面板路径返回旧形状（`list_notes` 为 `{notes}` 无 `total`）。`get_note` 仅在显式传 `payload.fields` 时投影且保留顶层 `revision`；四组字段定义在 `http.js`（`meta`/`outline`/`claims`/`body`）。`client.js` 不含 `agentView`。
- **poll 分页只读缓存**：`executePoll` 闭包缓存最近一次轮询的 `skipped`/`baselineSkipped`（TTL 10min、按 `sourceId` 隔离），**传非空游标时绝不调 `watch.runCycle`**（poll 有真实模型副作用），无缓存返回 `POLL_CURSOR_CACHE_MISS`。两个数组用各自独立的游标与 limit。`summarizeWatchSkips` 从 `watch.js` 导出共用。`watch-state` 在 `runCycle` 内 300ms 合并写、内层 `finally` `force:true` 兜底、非轮询立即写（tick 合并 `autoGridAt` 处须 `force:true`）。
- **settings.get sections 与目录缓存**：默认 `["settings","editorial"]`（不含 catalog 和提示词全文），`sections` 可选 `settings/editorial/catalog/templates/all`（`["all"]` 恢复旧完整形状）。`discoverEditorialModels` 默认 `cache:false`（直调兼容），`editorialRuntimeInfo` 传 `cache:true` 走按 `ctx.llm` WeakMap 的 30s TTL 缓存且仅缓存成功结果；`editorialRuntimeInfo` 默认 `includeCatalog/includeTemplates:true` 保证面板不变。
- **E5 门禁**：`model-policy.js` `semanticConfirmationVerdict(patch, {confirmSemanticChange, userIntent})` 只认顶层 options（≥6 字 userIntent），拦 `synthesis.tier`、`assessment.prompt`、`synthesis.prompt`（不拦 `threshold`）。接在 `tools.js` `settings.update` 的模型策略拦截之后，面板 HTTP `set_settings` 不过此门禁。拒绝/成功分别写 `semantic-policy-denied`/`semantic-policy-confirmed` 到 `model-policy-audit.ndjson`。
- **renderJson 预算兜底**：非 execute 限制，仅渲染层超 20,000 字符时转可解析摘要（键名全部截断、三档缩减 + 固定键 `minimalRenderSummary` + 非对象分支），保证任何极端输入渲染文本 <24,847 且 `JSON.parse` 通过。
- **端到端验证脚本**：`node plugin/scripts/verify-s3-contract-e2e.mjs [--out x.json]`（离线临时根 60 篇合法种子笔记，走 `tools → manageDispatch → http.dispatchAction → store` 真链路，同时断言面板路径不变，脚本入口有 main 守卫可重复运行）。TDD 下一阶段的 `.test.pending` 文件不要留在 `tests/*.test.mjs` 通配里跑全量 verify（`node --test` 会把它们跑进去）。

## 0.15.1 S4 成文链路要点

- **E1 安全子集**：orchestrator `auto` 分支对拼接指南调 `dedupeTemplateGuidePrompt`（实测 24,870→14,555 字符，7 头全在），assessment/synthesis `renderEditorialPrompt` 传 `dedupeExactCommunity:true`（只去完全相同文本保留首行 id，`pack` 原数组不动所以后行 id 仍能校验通过）。
- **E2 分块 map-reduce**：阈值 `editorialChunkThresholdBytes`（默认 96KB）与块上限 `editorialChunkMaxBytes`（默认 64KB，硬顶 128KB）可在非模型 config 调；仅当 `remainingRunBudget >= 2 && chunks.length <= maxMapCalls` 才分块，否则回退单次成文。map/reduce 都走 `askJson`（租约、预算、熔断、审计全生效）；checkpoint 在 `local/synthesis-checkpoints/<bvid>`，`chunkContentHash` 不含 warnings 防漂移；笔记提交 `runSerialized` 内 `clearSynthesisCheckpoints` 清理，失败保留续跑；reduce `reducePack` 去掉大 transcript 但保留 `mapClaims`、热评 `comments` 与 200 条弹幕样本，`checkSynthesis` 闭包仍对完整原 `pack` 复核。
- **E3 局部重试与账本**：`askJson` 支持 `buildRetryPrompt` 返回 `{prompt, system?, patchPlan}` 与 `currentSystem`/`activePatchPlan` 状态机。merge 严格限制：显式 `targetIndices` 长度等于 claims 且全部属于 `idxList`，或未带 `targetIndices` 但条数恰好等于 `idxList.length`；`cleanPatch` 只含 `targetIndices?/claims`（不透传 title/overview/templateData/conflicts），否则直接当完整草稿 `check`。修复统计用 `claimIndex + 证据签名` 去重账本，先算每 claim 未过滤净差配对替换再算纯 drop（防跨 claim 同引文误算 drop）。`DATA_RULE` 文本含裸 `<evidence>` 开标签，测试解析 evidence JSON 必须从 `options.messages` 而非拼接了 system 的字符串提取（本阶段踩坑）。

## 0.16.0 S5-A 要点（F1 队列 + F2 退避）

- **工具入口与 schema**：批量队列入口挂在 `bili_notes.poll` 的 `action` 参数上（默认 `'cycle'` 保持原轮询；新增 `plan_batch`、`start_batch`、`get_progress`、`get_result`、`cancel_batch`、`advance_batch`）。`poll` 单独使用 `pollOutputSchema`（在 `watchOutputSchema` 基础上把 `status` 放宽为 object|string、`startedAt/finishedAt` 可空、`error` 可空），因为 DSH 会校验每个成功返回值对 `output.schema` 的符合性。共享参数 `limit` 在 schema 上限 200，但代码中 `cycle` 仍经 `normalizeToolLimit` 严格卡 1–99、`get_result` 卡 1–200。新参数全部写进 `additionalProperties:false` 的 `properties`。
- **队列模块 `job-queue.js`**：`createJobQueue({ dir, runner, defaultConcurrency, leaseFactory, maxItemAttempts, onJobActive, onJobSettled, now, logger })`。每个 job 一个协调协程 + 有界 worker 池（并发 1–4），`activeLoops` 防重入；`runner` 上下文带 `{ signal, jobId, modelPolicyLease, attempt, options }`（`leaseFactory` 每 job 建一次共享租约存于内存 `runtimeLeases`，绝不落盘）。持久化只走 `serializeJob` 白名单 + `.tmp`→`renameSync` 原子写；`dispose()` 先同步落盘可恢复快照再置 `disposed=true`，此后 `persistNow` 短路保证旧实例晚返回的 runner 绝不覆盖新实例磁盘文件。
- **生命周期与 `watch` 预留防重复（两轮独立审查沉淀的关键设计）**：
  - 预留状态在 `watch` 闭包内 `batchReservedOwners: Map<bvid, Set<jobId>>`（owner 隔离，两个 job 重叠同一 BV 不会误释放对方），`runCycle` 遇到预留 BV 跳过并记 `reason:'BATCH_RESERVED'`。
  - 预留建立时机：`job-queue` 在 `runCoordinator` 首行（任何 `await` 与 worker 认领之前）同步调 `onJobActive(jobId, pendingAndRunningBvids)`——`ensureLoop` 调用 async 函数会同步执行到第一个 `await`，因此无论是 `startBatch` 新启动还是崩溃恢复自动续跑，都在 `startBatch`/`listJobs` 返回前完成预留，**绝不能在 `await queue.startBatch` 之后再预留**（快条目会先把释放跑完导致永久残留）。
  - 预留释放时机：① item 在 `runner` 的 `finally` 释放自身 BV；② `onJobSettled`（`maybeNotifyJobSettled` 严格判断 `isJobSettled`：job 终态且无 `pending`/`running` 项，在 coordinator 收尾、`cancelJob` 与 `ensureLoop` `finally` 兜底，幂等只触发一次）全量清掉该 job 剩余预留（覆盖 fatal `JOB_FATAL_ABORTED` 排空与 `cancel` 时未进 runner 的 pending 项）。`cancel_batch`/`get_progress` **绝不**在 `running>0` 时手工全量撤预留（协作式 abort 收尾期间被 poll 重捡会重复执行）。
- **失败与 watch-state 口径一致性**：
  - `runner` 传给 `recordBatchOutcome` 的 `retryable` **仅在 `typeof result.retryable === 'boolean'` 时透传**：`watch` 口径里只有 `retryable === false` 才算硬失败立即 `dead:true`，未带 `retryable` 的 `PIPELINE_FAILED` 等失败是软退避（1h/6h/24h、满 4 次才死信），强写 `=== true` 布尔会把软失败一次打进死信。
  - `recordBatchOutcome` 未传 `sourceId` 时用 `store.getCollection` 按收藏夹 `entries` 反查归属文件夹；`done`/`skipped`（评估未收录）写 `knownBvids`；`ABORTED`/取消/`EDITORIAL_MODEL_CALL_BUDGET_EXCEEDED`/`AUTHORIZED_ROUTE_CHANGED`/`JOB_FATAL_ABORTED` 不写失败惩罚；`stopCodeOf` 命中（412/429）触发 `noteStop`（无 `retryAfterMs` 时兜底 10 分钟冷却）。
  - dryRun 并发安全（三轮审查沉淀）：批次条目恰在 `watch.runCycle({dryRun:true})` 执行期间收尾时，`recordBatchOutcome` 把真实结果 push 到 `pendingBatchOutcomes`（不碰 state、不写盘）。`runCycle` 进入 `inRunCycle=true` 前先快照 `preCycleDryState`/`preCycleHoldMs`，且 `dryRun` 自身遇 `refresh` 412/429 时也不调 `noteStop`（`if (!dryRun) noteStop(sync)`）；`finally` 先清 `inRunCycle/runCycleDryRun` 并**回滚** `state`/`holdUntilMs` 到周期前快照（防 dryRun 自身内存副作用被顺带落盘），再 `deferWrite:true` 重放真实结果并 `force:true` 写一次（`!dryRun || hadDeferredBatchOutcomes`）。非 dryRun `inRunCycle` 期间用 `writeStateFile({ force: false })` 走正常节流。
  - 僵尸终态清理：`job-queue` `ensureInit` 读盘遇终态 job 残留 `pending/running` 项一律归一为 `cancelled` 并落盘（避免取消后崩溃/`dispose({cancel:true})` 留下 `running:1` 僵尸 job 导致每次 `get_progress` 白等 20s）；`dispose({cancel:true})` 把 `running` 也标 `cancelled`；`cancelJob` 终态分支同样兜底清理。`inFlightJobIds` 会在 `start_batch` 因其它在跑批次而全部/部分跳过时返回给调用方跟踪。
- **幂等与去重规则**：队列 `startBatch` 内部按 `bvid.trim()` 去重。显式 `idempotencyKey` 严格幂等（命中含终态的已有 job，终态时 hint 提示 `forceNew:true` 才另起），且工具层在传显式 `idempotencyKey` 时不做在跑过滤直接走幂等命中；**自动派生幂等键**（排序 BV + `planHash`）只对**非终态** job 去重（取消/跑完后重跑自动新建 job，不会误返回 `cancelled` 旧 job），`start_batch` 计划/无显式 key 显式条目都会排除 `getActiveBatchBvids()`（计划计入 `skipsByReason.BATCH_IN_FLIGHT`）。显式 `items[].bvid` 在 `tools.js` 严格校验 `/^BV[0-9A-Za-z]{10}$/`（防中文脏串触发搜索式 `run` 浪费预算），`templateId` 校验 `/^[a-z][a-z0-9_-]{0,39}$/`。
- **F2 退避链路**：`model-runner.js` `numericHint` 只接受有限正数 `number` 或非空 `string`（防 `Number(true)=1` 或 `[5000]` 遮蔽真退避），`safeFailure` 优先保留 `providerRetryAfterMs/retryAfterMs` 键防截断，`transportHints` 用 `firstNumericHint` 遍历候选取首个有效值；`editorial-selfheal.js` `retryDelayMsForFailure` 取 `max(localBackoffMs, upstreamMs)`，`MAX_UPSTREAM_RETRY_DELAY_MS` 为 **300,000 ms（5 分钟）**（300s 内完整服从上游提示，>300s 病态超长值封顶 5min 为审查确认的折衷），0.16.0 原实现对 `sleepWithSignal` 睡完后的 `canStartRetry()` 超窗返回 `buildFailure(failureFields, false)`（强转硬失败）；0.16.1 更正为：睡眠前先算剩余阶段窗口，`waitMs >= remainingRetryWindowMs` 时不睡直接返回默认软失败；睡后超窗同样返回默认软失败（`retryable:true`，由 watch/queue 走 1h/6h/24h 退避），仅 `signal.aborted` 仍返回不可重试失败；`editorial-selfheal.js` 的 `classifyModelFailure`/`numericOrNull` 在 0.16.1 改为严格只接受有限非负数或非空数字字符串（N3 残留闭环）。`editorial.js` 失败分支用 `...result` 展开，自动透传 `retryAfterMs`/`providerRetryAfterMs` 无需改动。

## 0.16.1 审计缺陷修复要点（2026-12-28 02:20，代码提交 `0ab69fd`）

- **`engines.dsh` 安装兼容**：`plugin/package.json` 改为 `"^0.3.0-rc.1 || ^0.4.0-rc.1"`。隔离实机全新 profile `rm17`（无 `compatibility.json`、未 `allow-version`）上 `dsh plugin --profile rm17 add dsh-zhiku-0.16.1.tgz` 首次 exit 0；`0.16.0` 及更早包在 DSH 0.4.0-rc.1 上仍需 exact-version 豁免（历史包未改）。
- **崩溃恢复首动作前初始化**：`tools.js` `executePollBatchAction` 参数校验后即 `await queue.init()`（在 `computePlanNow`/`getActiveBatchBvids`/items 过滤之前）；`orchestrator.getActiveBatchBvids()` 额外 `void batchQueueInstance.init()` 防御（`ensureInit` 同步执行并先 `ensureLoop`→`notifyJobActive`）。`plan_batch`/`start_batch` 计划模式 empty 返回补 `inFlightJobIds`/`nextAction`。回归：`opt-s5-queue-tools.test.mjs` F1-17。隔离实机：崩溃 fixture `job_cafe000000000003`（3 项）存在时首个 `start_batch`（无 key，items 含 `BV1jh4y147RB`+`BV1CN41117HN`）返回 `total:1, skippedInFlightCount:1, inFlightJobIds:[新 job, job_cafe000000000003]`；新 job 仅含 `BV1CN41117HN`，崩溃 job 含 `BV1LNW3ekEeC`/`BV1kSujzxENv`/`BV1jh4y147RB`，无重复派发。
- **F2 超窗语义**：`orchestrator.askJson` 睡眠前预检剩余窗口（`waitMs >= remaining` 立即软失败、不睡）；睡后超窗软失败（不再 `retryable:false`），abort 仍硬失败。测试 `opt-f2-retry-backoff.test.mjs`：既有 C3 加 `r.retryable === true`；新增首调耗时 90s + 429/300s 提示 → `calls=1, slept=[]`、软失败。
- **N3 严格解析**：`editorial-selfheal.js` `numericOrNull` 只接受有限 `number` 或非空数字 `string`；`classifyModelFailure` 经 `firstPositiveRetryAfter` 遍历候选，拒绝 `[600000]`/布尔/空白串/对象；合法 `'45000'`/数字仍有效。
- **批次预算优雅停止**：`job-queue.js` 不再把 `EDITORIAL_MODEL_CALL_BUDGET_EXCEEDED` 当路由级致命错误扫尾；预算命中条目保持 `failed/EDITORIAL_MODEL_CALL_BUDGET_EXCEEDED`，其余未执行项 `cancelled/BATCH_BUDGET_PAUSED`（可重新 `start_batch` 续跑），`job.status='failed'` + `error.code` 预算码；watch 对该码非惩罚。`tools.js` `plan_batch`/`start_batch` 返回 `batchModelCallBudget` 且超预算附 `budgetHint`；工具描述同步。测试：`opt-job-queue.test.mjs`（预算 `counts.failed=1, cancelled=1`、未执行项 `BATCH_BUDGET_PAUSED`）、`opt-s5-queue-tools.test.mjs` F1-18（预算 1 → 不派发后续、不进 watch 失败、重新 start_batch 续跑 3/3）。
- **`autoStart:false` 持久化**：`serializeJob`/`normalizeLoadedJob`/job 对象带 `autoStart`；`ensureInit` 跳过 `autoStart:false` 的恢复；显式 `pumpJob` 启动后置 `autoStart=true`。测试：`opt-job-queue.test.mjs` 新增重启用例。
- **`plan_batch` 的 `limit`**：未传 `itemsLimit` 时共享 `limit`（1–200）作为预览条数；`itemsLimit` 优先、`plannedCount`/`batchLimit` 不变；schema 描述同步。F1-1 与实机 run14 验证（`batchLimit:3, limit:2` → `itemsReturned/itemsLimit/items.length=2, plannedCount:3`、`skippedCount:25 (LIMIT21+DEAD_LETTER4)`）。
- **dryRun+refresh 警告**：`watch.js` 文案改为准确说明 `syncFavorites` 仍写 collections/mirror、本轮不创建笔记/评估且不写 watch 计划状态（在跑批量作业真实结果仍落盘）；`host.test.mjs` 与 F1-15 同步断言。
- **验证**：`npm run verify` 6/6 exit 0：单测 **935 pass / 0 fail**（930 + 新增 5）、client-smoke PASS、interaction 130/0、真实 Chrome browser-smoke 141/0（92 pages）、check-size PASS（1,558,371/1,572,864 B）、typecheck exit 0；`verify-isolated-install.mjs` exit 0（version=0.16.1 files=71 statusBytes=4444 settingsGetBytes=874 生产未变）；`verify-s3-contract-e2e.mjs` exit 0（面板兼容 true，记录 `docs/verification/s3-contract-e2e-0.16.1.json`）；隔离实机生产指纹前后全同（`notesJson=422`、`collections=19`、`jobsDir=false`），生产 `desktop` 仍 0.14.6、未重启。详细记录 `docs/verification/optimization-s5-a-0.16.1-2026-12-28.json`。
- **已知边界**：显式不同 `idempotencyKey` 仍不做在跑过滤（0.16.0 既有设计）；预算耗尽后作业终态仍为 `failed`，续跑需新 `start_batch`；单批结构上限 1000，预算默认 200 可调高至 5000。

