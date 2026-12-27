# Changelog

所有值得注意的变化记录在这里。版本遵循语义化版本；0.13.4 是首个公开分发的干净版本。

## [0.16.1] — 修复 0.16.0 审计缺陷：engines 兼容 DSH 0.4.0-rc.1、崩溃恢复首动作前队列初始化、F2 超窗软失败、N3 严格解析、批次预算优雅停止与计划参数（2026-12-28，正式发布 GitHub Release v0.16.1；本机已安装，未发布到 npm；代码提交 `0ab69fd`）

### 依据

- 对 0.16.0 做独立审计与隔离实机测试后，用户指令「全部修复」。本版本只做缺陷修复与可用性收口，不新增功能、不改生产数据/模型策略；修复阶段的测试与隔离实机运行在隔离临时目录内完成。随后按用户指令「真机实测」，2026-12-28 02:36–02:44 已把 0.16.1 装入真实 `desktop` profile 并由运行中桌面宿主热重载激活（未重启宿主）；02:48 用户重启 DSH 后，冷启动自动加载 0.16.1，并按「已重启，继续实测」在真实桌面宿主/生产数据上完成 1 条真实批量成文（生成笔记 `note_my67jd6u_zoq2np`）。详见下「真机验收」与「重启后真机续测」。

### 修复项（对应审计问题 1–5）

1. **【阻断·安装】`engines.dsh` 兼容 DSH 0.4.0-rc.1（`plugin/package.json`）**：声明由 `^0.3.0-rc.1` 改为 `^0.3.0-rc.1 || ^0.4.0-rc.1`。
   - 实机证明：`npm pack --ignore-scripts` 产出 `dsh-zhiku-0.16.1.tgz`（974,846 B、71 files、shasum `0622699f8218bdfa42f30c756ed9ef25df036260`）；在全新 `rm17` profile（无 `compatibility.json`、未执行 `allow-version`）上 `DSH_HOME=<temp> dsh plugin --profile rm17 add <tgz>` **首次 exit 0**，安装为 `dsh-zhiku 0.16.1`，engines 为 `^0.3.0-rc.1 || ^0.4.0-rc.1`；`compatibility.json` 不存在。
2. **【高·正确性】崩溃遗留 job 在重启后首个动作前完成队列初始化，跨批在跑排除恢复生效**：
   - `tools.js` `executePollBatchAction` 在参数校验后、`computePlanNow`/`getActiveBatchBvids`/任何 `start_batch` 过滤之前执行 `await queue.init()`；`orchestrator.getActiveBatchBvids()` 增加防御性 `void batchQueueInstance.init()`（`ensureInit` 同步执行，首行即注册崩溃续跑 job 的预留）。
   - `plan_batch` 与 `start_batch` 计划模式的 empty 返回补 `inFlightJobIds` 与 `nextAction`（全部被 `BATCH_IN_FLIGHT` 排除时可继续跟踪原作业）。
   - 回归测试：`opt-s5-queue-tools.test.mjs` F1-17（磁盘崩溃遗留 `job_3333333333333333` + 首个 `plan_batch`/`start_batch` 无显式 key，B1 被跳过且只由恢复 job 处理一次、B2 只进新 job）。
   - 隔离实机复测：在临时数据副本写入崩溃遗留 `job_cafe000000000003`（3 项：`BV1LNW3ekEeC` running、`BV1kSujzxENv` pending、`BV1jh4y147RB` pending），真实 headless 宿主 `rm17` 首个动作 `start_batch`（无 `idempotencyKey`，显式 items `BV1jh4y147RB` + `BV1CN41117HN`）返回 `total:1, deduplicated:false, skippedInFlightCount:1, inFlightJobIds:["job_02f2576ec493bef3","job_cafe000000000003"]`；两个 job 文件落盘后：`job_02f...` 仅含 `BV1CN41117HN`，`job_cafe...` 含 `BV1LNW3ekEeC`/`BV1kSujzxENv`/`BV1jh4y147RB`，同一 BV 不再被两个作业重复派发。
3. **【中·失败语义】F2 睡后超窗不再强转 `retryable:false` 进死信，且不为超窗冷却白睡**（`orchestrator.js` `askJson`）：
   - 睡眠前计算剩余阶段窗口：`waitMs >= remainingRetryWindow` 时不睡、立即返回默认软失败 `buildFailure(failureFields)`；睡眠后 `!canStartRetry()` 同样返回默认软失败（瞬时 429/transport 失败保持 `retryable:true`，由 watch/queue 走 1h/6h/24h 退避）；abort 分支仍为不可重试失败。
   - 测试：`opt-f2-retry-backoff.test.mjs` 既有 C3 增加 `r.retryable === true` 断言；新增「首调已耗时使 cooldown 超出剩余窗口 → 0 次睡眠、calls=1、软失败」用例。
4. **【中低·N3 残留】`editorial-selfheal.js` 严格数值解析**：`numericOrNull` 只接受有限非负数或非空数字字符串（拒绝数组/布尔/对象/空白串）；`classifyModelFailure` 用 `firstPositiveRetryAfter` 遍历 `providerRetryAfterMs/retryAfterMs` 候选，`[600000]`、`true`、`false`、`"   "`、`{ms:600000}` 不再被 `Number()` 强转成延迟；合法数字字符串/数字仍生效。测试：`opt-f2-retry-backoff.test.mjs` 新增 N3 残留用例。
5. **【低·口径/可用性】批次预算与计划参数收口**：
   - **模型调用预算优雅停止**：`job-queue.js` 将 `EDITORIAL_MODEL_CALL_BUDGET_EXCEEDED` 从路由类致命码中拆出——预算耗尽时立即停止派发后续条目；命中预算的条目保留 `failed/EDITORIAL_MODEL_CALL_BUDGET_EXCEEDED`，尚未执行的 `pending/running` 条目标 `cancelled/BATCH_BUDGET_PAUSED`（不再被扫成 `failed/JOB_FATAL_ABORTED`），`watch` 口径下预算码非惩罚、不进死信；作业状态为 `failed` 且 `error.code` 为 `EDITORIAL_MODEL_CALL_BUDGET_EXCEEDED`，新的 `start_batch` 可继续剩余条目。`tools.js` 在 `plan_batch`/`start_batch` 返回 `batchModelCallBudget`，条目数超过当前预算时附 `budgetHint`；相关工具描述与 `AGENT.md`、本 CHANGELOG 同步更新。测试：`opt-job-queue.test.mjs` 更新预算用例并断言未执行项 `cancelled/BATCH_BUDGET_PAUSED`；`opt-s5-queue-tools.test.mjs` 新增 F1-18（预算 1 → 仅派发 1 条、未执行 2 条 cancelled、不进 watch 失败、重新 `start_batch` 成功继续全部 3 条）。
   - **`autoStart:false` 重启后不再自动跑**：`job-queue.js` 在 job 对象与 `serializeJob`/`normalizeLoadedJob` 持久化 `autoStart`；`ensureInit` 只把 `autoStart !== false` 的 queued/running job 放入 `resumeIds`；显式 `pumpJob` 启动后将其转为普通可恢复 job。测试：`opt-job-queue.test.mjs` 新增「重启后 `init.resumed===0`、保持 queued、显式 `pumpJob` 启动并完成」。
   - **`plan_batch` 的 `limit` 生效**：未传 `itemsLimit` 时共享参数 `limit`（1–200）作为 `items` 预览条数（`itemsLimit` 优先，`plannedCount`/`batchLimit` 不受影响）；schema 描述同步。测试：F1-1 增加 `limit:1` 断言（`itemsLimit/itemsReturned/items.length=1`、`plannedCount=2` 不变）；实机 run14 实测 `plan_batch folderIds:["4870815775"], batchLimit:3, limit:2` → `itemsReturned:2, itemsLimit:2, items.length:2, plannedCount:3, skippedCount:25 (LIMIT 21, DEAD_LETTER 4), batchModelCallBudget:200`。
   - **`dryRun+refresh` 警告文案改为准确**（`watch.js`）：原文「不会写任何本地文件」不准确（`syncFavorites` 仍会经 `store.saveCollection`/`mirrorCollectionIndex` 写 collections 与 mirror）；改为「会读一次收藏夹，syncFavorites 仍会更新本地收藏夹索引/镜像（collections 与 mirror）；本轮不创建笔记/评估、不写 watch 计划状态（其它在跑批量作业回传的真实结果仍会落盘）」。`host.test.mjs` 同步断言，F1-15 增加真实 `runCycle` 警告断言。

### 验证与证据

- `npm run verify` **6/6 全绿（exit 0）**：单测 **935 pass / 0 fail**（0.16.0 的 930 + 新增 5 项：`opt-s5` F1-17/F1-18、`opt-f2` 2 项、`opt-job-queue` autoStart 1 项），`client-smoke` PASS，`interaction-smoke` 130 pass / 0 fail，真实 Chrome `browser-smoke` **141 pass / 0 fail**（92 pages，Chrome 157.0.8103.38），`check-size` PASS（1,558,371 B / 1,572,864 B，`client.js` 未改），`npm run typecheck` exit 0。
- `node plugin/scripts/verify-isolated-install.mjs` exit 0：`version=0.16.1 files=71 statusBytes=4444 settingsGetBytes=874 prodSettingsUnchanged=true prodKbUnchanged=true prodLocalMtimeUnchanged=true`；`verify-s3-contract-e2e.mjs` exit 0（`panelListShapeLegacy:true, panelBootstrapUnchanged:true`，记录 `docs/verification/s3-contract-e2e-0.16.1.json`）。
- 隔离实机复测全程使用 `DSH_HOME=C:/Users/78221/AppData/Local/Temp/zhiku-rm-0.16.1/dsh-home`、profile `rm17`（headless + `@deepseek-ai/dsh-workspace` 插入，数据为生产副本），未装进生产 `desktop`、未重启 DSH。生产数据根前后指纹 `settingsSha/kbSha/watchStateSha/assessmentsSha/watchRulesSha`、`local` 全部 mtime、`notesJson=422`、`collections=19`、`jobsDirExists=false` 全部一致；隔离验证结束时生产 `desktop` 已装包仍为 `0.14.6`（随后真机验收已升级并激活 0.16.1）。详细记录见 `docs/verification/optimization-s5-a-0.16.1-2026-12-28.json`。

### 真机验收（2026-12-28 02:36–02:44，用户指令「真机实测」）

- **打包与安装**：`cd plugin && npm pack --ignore-scripts --pack-destination ../tmp/real-accept-0.16.1` 产出 `dsh-zhiku-0.16.1.tgz`（975,269 B、71 files、unpacked 3,968,639 B、shasum `a9b7924a4c3e5b501444472f750627a79a3b5b09`、sha256 `09e1d37cd0b22c37e744f9f65caf2beeabc4814a5fe9bf627367049406e721d5`），复制到 `~/.dsh/local-plugins/dsh-zhiku-0.16.1-20261228-0236.tgz`（sha256 与复制前一致）。`DSH_HOME=C:/Users/78221/.dsh dsh plugin --profile desktop remove dsh-zhiku` **exit 0**（`- dsh-zhiku 0.14.6`）；`add file:.../dsh-zhiku-0.16.1-20261228-0236.tgz` **exit 0**（`+ dsh-zhiku 0.16.1`）。`dsh-zhiku` 兼容性警告 0 条、未使用 `allow-version`、`compatibility.json` 不存在；仅提示 7 个既有无关插件不兼容（未改动它们）。
- **profile 与逐文件核对**：`package.json` 依赖改为新 tgz、`pnpm-lock.yaml` 引用新 tgz；`dsh.profile.bundles` 仍为 34 项且顺序不变、含 `dsh-zhiku`；`cordis.yml`/`cordis.patch.yml`/`pnpm-workspace.yaml` 哈希前后不变，仅 `package.json` 与 `pnpm-lock.yaml` 变化。安装目录 `~/.dsh/profiles/desktop/node_modules/dsh-zhiku` 为真实目录非符号链接，版本 **0.16.1**、engines `^0.3.0-rc.1 || ^0.4.0-rc.1`；与 tgz 解包内容逐文件 SHA-256 比对 **71/71 一致**（missing/extra/mismatch 均 0），`client.js` 1,558,371 B（sha256 `e357f70b3d42e2eebb475a08c647b36d89fab3dcdd88f74a912552c6fc4bf13e`）。
- **运行中宿主热重载（未重启、未强杀）**：桌面主进程 PID 27416 / 宿主 PID 20632（启动于 01:39）全程未变，端口 10992/9230 仍在；仅用 CUA 只读查看窗口，未操作或刷新窗口。修复结束时宿主 `startedBundles` 29/34，`dsh-zhiku` 0.14.6 因 engines 不兼容在启动时被排除，loader 无 `zhiku` 条目；CLI remove/add 后尚未触发重载。临时创建合法空 home patch `~/.dsh/cordis.patch.yml`（内容 `[]\n`，该路径由 HMR 监听）触发重新组合，loader 由 301→302 条，`zhiku` 条目出现且 active（state 2）、61 个 ESM 模块 URL 全部来自安装目录的 0.16.1；随后删除该临时文件（前后均不存在），`zhiku` 仍 active、`/zhiku/api` 与 `/zhiku/video` 注册在 10992。
- **真实宿主运行态调用（只读）**：通过运行中桌面宿主（Node inspector 9230）读取 Cordis 根上下文并调用实际已加载插件的 tools 注册表，临时 inspector 全局已清理。`bili_notes.status` → `ok:true, source:"bilibili", mode:"live", workspace.title="知库", workspace.registered:true, layout:"v3", http:"registered", scope.verified:true`，`dataRoot` 为生产知库根；只读 `bili_notes.poll {action:"plan_batch", limit:2}` 两次（清理临时 home patch 前后）均返回 `ok:true, plannedCount:673, totalCandidates:677, skippedCount:4, itemsReturned:2, itemsLimit:2, items.length:2`（`BV1VxUuBTETo`、`BV1AtE863E1W`）、`planHash sha256:ee2c0629…`、`batchModelCallBudget:200` 并附 `budgetHint`。备份的 0.14.6 `src/tools.js` 无 `plan_batch`/预算字段（grep 0 条），运行态响应与模块 URL 证明宿主执行的是刚安装的 0.16.1 代码。
- **生产数据完整性**：五文件哈希前后全同（`settingsSha e06901b09a4cfc39fdc0cfa91fb1412b3efe73930cc9bf0f32123e0b8658c1b8`、`kbSha 17a8616de8d33062315836e29262db24819d81ca75e60384bf78defc29faf872`、`watchStateSha cb312e7b0031a15ad3a791f7de8eb49b2ad06a4ff1be245fc876e21a925f3b90`、`assessmentsSha 218be067ee25773bc05a2094f931c4c5cac6db622c93323f2581b8c6d1296602`、`watchRulesSha 15436f304aa927e9b06c9eaea78da6312a0a5add7d24a224c4e52cdfc373c15c`）；`notesJson 422→422`、`collections 19→19`、`jobsDirExists false→false`；除 snapshots/media/bundles/sources/skills 外 1,876 小文件 / 71,860,513 B 聚合 SHA-256 同为 `482006a0a27f2c07460a8b2d17bb54bdb6cf315169990b36f2159dce89bf3c53`；唯一 mtime 变化为 `local/watch-state.json`（33,010 B、SHA 相同，插件加载按既有行为重写同字节）。
- **截至 02:44 的边界**：本阶段只做了只读调用，未在真实生产数据执行 `start_batch`/模型调用/账号写入/收藏夹同步，未重启桌面宿主（冷启动与真实批量成文由 02:48 重启后的「重启后真机续测」补验）；崩溃遗留 inFlight、F2、N3、预算优雅停止等其余修复仍以 935 单测与隔离实机（rm17）为验证依据，未在真实桌面宿主做故障注入。备份 `~/.dsh/backups/zhiku-desktop-before-0.16.1-20261228-0236`（旧 0.14.6 68 文件 + profile 元数据），证据归档于 gitignored `tmp/real-accept-0.16.1/`，结构化记录 `docs/verification/desktop-install-0.16.1-2026-12-28.json`。

### 重启后真机续测（2026-12-28 02:48–02:56，用户「已重启，继续实测」）

- **冷启动自动激活**：用户 02:48 重启后新桌面主进程 PID 21872 / 宿主 PID 20944（启动 02:48:01/02），旧 PID 20632/27416 已退出；端口改为 14768（inspector 仍 9230）。`~/.dsh/cordis.patch.yml` 不存在，profile 五文件哈希与安装后一致（安装包仍 0.16.1）；首次检查（18:50:37Z）loader 已有 302 条、`zhiku` 条目 active（state 2）、`startedBundles` 30（含 `dsh-zhiku`）、61 个模块 URL 仍来自安装目录，**无需任何临时 patch/HMR 触发**。真实宿主 `status` → `ok:true, source:"bilibili", mode:"live", workspace.title="知库", registered:true, layout:"v3", http:"registered", scope.verified:true`；只读 `plan_batch(limit:2)` → `plannedCount:673, totalCandidates:677, skippedCount:4, itemsReturned:2, itemsLimit:2, batchModelCallBudget:200, planHash sha256:ee2c0629…`。冷启动期间 `watch.enabled/autoRun/running` 均为 false；`asr.available:true`（sensevoice-local standby / deepseek-asr ready），`ocr` 缺失。重启期间生产数据除 `local/collection-autosync.json` 调度元数据（updatedAt/nextDueAt 更新，lastAttemptAt/lastSuccessAt 未变，未发生真实同步请求）与 `local/watch-state.json` 同字节重写（SHA 相同、mtime 更新）外无内容变化；settings/kb/assessments/watch-state/watch-rules 哈希与 02:44 基线一致，notes 422、collections 19、jobs 目录仍不存在。
- **真实批量作业（1 条，显式幂等键，写入生产数据）**：`bili_notes.poll {action:"start_batch", items:[{bvid:"BV1VxUuBTETo", title:"特厨探店|厨艺的影响到底有多大？横评南宁最火的两家生料", sourceId:"4870815775", templateId:"review"}], idempotencyKey:"accept-real-0.16.1-20261228-0252-BV1VxUuBTETo"}` → `ok:true, jobId:"job_14ef0634cac7f5be", status:"running", total:1, deduplicated:false, batchModelCallBudget:200`。作业文件 `B站笔记/local/jobs/job_14ef0634cac7f5be.json` 立即落盘（运行态 939 B → 终态 983 B，sha256 `817e23fd…`），createdAt `18:52:20.524Z`、finishedAt `18:54:51.535Z`、终态 `succeeded`、item `done/attempts:1/durationMs:151002`、`noteId:"note_my67jd6u_zoq2np"`。长轮询 `get_progress` 观察到 `running → done(1/1,100%) → succeeded`，`recentDone:[{bvid:"BV1VxUuBTETo", noteId:"note_my67jd6u_zoq2np"}]`；`get_result`（及 `itemStatus:"done"`）返回 1 条 done、code null、retryable false、hasMore false。
- **真实模型与成文链路**：`local/model-calls.ndjson` 新增 2 条 `synthesis` 真实调用，均 `provider:"magpie", model:"qwenwork/deepseek-flash", reasoningEffort:null, attempt:1, ok:true`，耗时 36,647 ms / 73,402 ms（`18:53:14.019Z` / `18:54:27.434Z`）；合成检查点 `local/synthesis-checkpoints/BV1VxUuBTETo/c-0-60d5b7b218193a03.json`（5,480 B）落盘后于成功提交时清理。生成笔记 `note_my67jd6u_zoq2np`：《南宁两家生料横评：火候决定差距》，`review` 模板，`createdAt 18:54:27.461Z`，revision `sha256:ae6dd92f…`，11 claims / 11 anchors / 5 references（1 条 external/official/provenance ai + 4 条 comment/community）/ 4 sources / 9 pending/unresolved；质量检查 schemaValid/bodyPure/pendingFourPlaces/sourceLevelsApplied/integritySealed/hash 均具备；`bili_notes.library list_notes(filter BV1VxUuBTETo)` 返回 `total:1`。落盘笔记 JSON 30,306 B（`收藏夹/fav_4870815775/notes/note_my67jd6u_zoq2np.json`，sha256 `e9439c33…`）、Markdown 16,284 B（sha256 `592aa2b2…`）、版本快照 31,690 B；字幕侧车 `notes/note_my67jd6u_zoq2np.transcript.json` 10,237 B，`transcriptSource:"bilibili", provenance:"ai", language:"ai-zh", 101 行`（走 B 站 AI 字幕，非主机 ASR 转写）。
- **快照**：`B站笔记/snapshots/BV1VxUuBTETo/p1/20261227-185427/` 核心完整（`complete:{meta,html,subtitles,danmaku,hotComments}` 均 true；`contentHash sha256:9620843f…`、hashVersion 2；字幕 101、弹幕 200、热评 100、repliesCaptured 2313；6 文件 556,131 B）；**原片备份失败：`videoBackup:{status:"failed", code:"VIDEO_UNAVAILABLE"}`（media/video 为空，按设计不影响笔记）**。
- **作业后语义**：`plan_batch` 变 `plannedCount:672, totalCandidates:676, skippedCount:4 (DEAD_LETTER), planHash sha256:aec4e85f…`，首个候选变为 `BV1AtE863E1W`（`BV1VxUuBTETo` 已排除）；同幂等键重放 `start_batch` → 同 `jobId`、`status:"succeeded"`、`deduplicated:true`，未新建作业；`cancel_batch` 终态作业 → `alreadyFinished:true, counts.done:1`；`jobs/` 仍只有 1 个作业文件；最终 `status/watch.running:false`，宿主 PID 20944 存活，`homePatchExists:false`。
- **生产数据真实变化（全部归因于本次成功笔记）**：小文件清单 1,876 → 1,882（+7 新增、-1 草稿、6 修改、1,869 不变），字节 71,860,513 → 71,974,871。新增：`bvid-attempt-gate.json`(156 B)、作业 JSON(983 B)、`snapshot-dup-prune.json`(160 B)、版本快照(31,690 B)、字幕侧车(10,237 B)、笔记 JSON(30,306 B)、Markdown(16,284 B)；移除：`local/drafts/BV1VxUuBTETo.json`(250 B，提交后清理)；修改：`kb.json` 4,818,878→4,841,776、`local/assessments.json` 427,919→428,804、`model-calls.ndjson` 676,298→677,376、`watch-state.json` 33,010→32,823、`collections/fav_4870815775.json` 与 `收藏夹/fav_4870815775/index.json` 各 18,778→18,837；新增快照目录 6 文件 556,131 B；`settings.json`、`watch-rules.json` 哈希不变，未做账号写入或收藏夹同步。`notesJson 423`、`collections 19`；前后完整指纹/清单差异见 `tmp/real-accept-0.16.1/restart/`。
- **边界**：本轮只生成 1 篇真实笔记；未验证主机 ASR 转写（走 B 站 AI 字幕）、原片备份失败 `VIDEO_UNAVAILABLE`、OCR 仍缺失；未执行账号写入/收藏夹同步；未在生产数据制造崩溃/F2/N3/预算故障注入（仍以 935 单测与隔离 rm17 为据）；真实宿主调用经由 tools 注册表实际插件实例，未做新会话/面板界面的逐项人工点击验收。证据 `docs/verification/desktop-restart-real-batch-0.16.1-2026-12-28.json`。
- **正式发布 GitHub Release（发布后核验）**：[知库 v0.16.1 · 异步批量作业队列、超时/缓存/成文可靠性收口与审计缺陷修复](https://github.com/luxiaosen1995/dsh-zhiku/releases/tag/v0.16.1) 已公开为 **Latest**，`draft:false`、`prerelease:false`，`publishedAt:2026-12-27T19:12:55Z`（北京时间 2026-12-28 03:12）；不发布到 npm（`npm view dsh-zhiku version` 返回 404）。附注标签 `v0.16.1`（tag object `8f5b1a452843583f3513c6edf46bdcfb86f36945`）指向正式发行文档提交 `3e8dc9943f9122d9343ae97c6bdebfaa3727e81f`（`docs: 发布 v0.16.1 正式版说明与安装校验信息`）。Release 仅含两资产：[dsh-zhiku-0.16.1.tgz](https://github.com/luxiaosen1995/dsh-zhiku/releases/download/v0.16.1/dsh-zhiku-0.16.1.tgz)（975,322 B，GitHub digest `sha256:fb12c06e9acd500c016ec5256093b01d77aa24a3154aac4bff2eca5b036d7b5e`）与 [dsh-zhiku-0.16.1.tgz.sha256](https://github.com/luxiaosen1995/dsh-zhiku/releases/download/v0.16.1/dsh-zhiku-0.16.1.tgz.sha256)（87 B，digest `sha256:9a3473e01b5dc581a35f652e9e38e1d0cae4c7900e17d488b7918943fe598d91`）。草稿先上传并核验，发布前后用 `gh release download` 下载回临时目录与本机构建逐字节及 SHA-256 一致（临时下载件已清理）；发布正文与本地 `release/v0.16.1-release-notes.md` 一致（8,360 字符）。正式归档由最终 `plugin/` 源码构建，解包 71 文件与源码对应文件逐字节一致；已用官方 CLI `remove`/`add` 装入本机 `desktop` profile（`dsh-zhiku` 兼容警告 0 条），安装目录为真实目录、71/71 文件与正式归档逐字节一致，`README.md` SHA-256 `376526b9…`、`client.js` 1,558,371 B（`e357f70b…`），安装时宿主保持运行（仅包内 README 更新，运行代码未变）。完整记录 `docs/verification/release-v0.16.1-2026-12-28.json`。
- **GitHub Actions 最终门禁**：正式提交 `3e8dc99` 的 main verify run [52157566799](https://github.com/luxiaosen1995/dsh-zhiku/actions/runs/52157566799) `completed / success`；附注标签 `v0.16.1` verify run [52157568499](https://github.com/luxiaosen1995/dsh-zhiku/actions/runs/52157568499) `completed / success`。工作流只在 Ubuntu 验证，不构建归档或修改 Release；发布后纯文档回填提交仅记录核验，不改变标签指向或 Release 资产。

### 已知边界（未改变的设计）

- 显式不同 `idempotencyKey` 的两个批次仍代表两个独立批次，工具层对显式 key 不做在跑过滤（0.16.0 既有设计，命中同 key 幂等优先）；自动 key（省略 `idempotencyKey`）与计划模式才跳过在跑批次 BV。
- 预算耗尽后作业状态仍为 `failed` 且 `error.code` 为 `EDITORIAL_MODEL_CALL_BUDGET_EXCEEDED`，但未执行项为 `cancelled/BATCH_BUDGET_PAUSED` 且不罚 watch；需调用方再次 `start_batch` 继续。
- `batchModelCallBudget` 默认 200 可由用户设置页调高至 5000；单批结构上限仍为 1000 项，超预算批次建议按 `budgetHint` 拆批。


## [0.16.0] — 异步批量作业队列与确定性批量计划、低于缓存 TTL 的轮询预算与上游 Retry-After 退避（2026-12-28 01:36，本机构建，未推送 main、未发 Release；代码提交 `6b52a8a`）

### 范围与收益口径说明（S5-A：F1 + F2；至此 v2.1 清单内插件仓库可交付项 S0–S5-A 全部闭环）

- 对应 `optimization-plan-2026-12-27.md`（v2.1）S5-A：**F1** 插件内建单进程持久化异步作业队列 + 确定性批量计划 + `start_batch`/`get_progress`/`get_result`（另配 `plan_batch`/`cancel_batch`/`advance_batch`）与低于缓存 TTL 的 `poll` 单次预算；**F2** 插件侧模型重试退避取 `max(本地退避, providerRetryAfterMs)`。外部依赖项 **F3–F6**（宿主 `run_code` SDK 裁剪、worker 提示精简、openviking 记忆注入、宿主 compaction 与宿主 `llm/retry`）不在本仓库代码范围，需求单见 `docs/analysis/external-optimization-requests-2026-12-27.md`。
- **收益口径诚实定位**：F1 针对的是宿主计费步数（目标 <900）、长阻塞超 TTL 导致的整段未缓存 input 重付（实测 30 步 3.82M `cacheRead=0`）以及 Agent 主动 `inspect` 次数。上述收益依赖「用户在维护窗口安装并重启 + 会话按新指引使用后台队列 + 外部 F3/F4/F5 配合」后的真实运行对照实验验证，本版本不在未实测前宣称 394M → 120–140M 已达成；F2 直接消除插件侧无视 `providerRetryAfterMs` 的 1.2s 后重试（上限口径如实写明见下）。

### F1 异步作业队列与批量契约（用户/Agent 可见）

- **新模块 `plugin/src/job-queue.js`**：
  - 每个 job 一个 JSON 文件 `<localDir>/jobs/<jobId>.json`，采用 `serializeJob` 显式白名单（绝不落盘 signal/AbortController/lease/函数）+ `.tmp` → `renameSync` 原子替换写入。
  - **生命周期与崩溃恢复**：每个 job 只有一个协调协程（`activeLoops` 防重入）与有界 worker 池（并发 1–4，默认取 `editorial.runtime.concurrency` 夹逼 1–4）；同步认领 `pending` item 置 `running` 无 await 间隙，不会并发重复认领。`ensureInit`（任意公开方法首调自动懒初始化）把磁盘 `running` job 的 running 项重置为 `pending`、`status` 回 `queued` 并自动后台续跑；已 `done`/`skipped`/`failed`/`cancelled` 的条目绝不重跑。终态文件若残留 `pending/running` 项（如取消落盘后进程崩溃）在初始化时统一归一为 `cancelled` 落盘，杜绝僵尸 job 卡满长轮询。`dispose({cancel:false})` 先把非终态 job 安全落盘再置 `disposed=true`（此后旧实例 worker 晚返回绝不写盘覆盖新实例文件），`dispose({cancel:true})` 以 `cancelled` 落盘（含 running 项归一）。
  - **执行与共享租约预算**：`leaseFactory` 每 job 调一次生成共享 `modelPolicyLease`（存于内存 `runtimeLeases`），`runner` 调 `orchestrator.run({ request: item.bvid, allowDemo:false, explicitRunRerun:false, trigger:'watch', templateId?, signal, modelPolicyLease, forceRetry? })`——未变化项由 C1/C2 指纹缓存短路（0 模型调用复用已有笔记或跳过未收录项），预算检查与 `budget.used += 1` 同步预扣保证并发不超支。`AUTHORIZED_ROUTE_CHANGED` 与 `EDITORIAL_MODEL_CALL_BUDGET_EXCEEDED` 属批次级致命错误：立即终止批次为 `job.status='failed'`，剩余未跑项标 `failed`/`code:'JOB_FATAL_ABORTED'`，避免预算耗尽后继续空耗。默认 `maxItemAttempts:1`（队列内不自动重试软失败；普通失败交 `watch` 退避策略）。
  - **状态枚举**：`job.status` 为 `'queued'|'running'|'succeeded'|'cancelled'|'failed'`；部分条目业务失败时 job 仍记 `'succeeded'` 并以 `counts.failed` / `failedByCode` 表达。`progress.completed = done + skipped`，`percent` 按 `finishedItems = total - pending - running` 计算。
- **`watch` 协同（防并发重复与状态一致）**：
  - `watch` 维护按 owner（`jobId`）隔离的预留表 `batchReservedOwners: Map<bvid, Set<jobId>>`，普通 `runCycle`（含手动 `poll` cycle 与自动轮询）遇到预留中的 BV 跳过并记 `skipped` reason `'BATCH_RESERVED'`（不改 `knownBvids`、不消耗 `limit`）；`getBatchPlanInputs` 只读返回与 `runCycle` 同源的规则、每夹状态（含 failures）与 `notedBvids`（含回收站抑制 BV），不写状态、不同步收藏夹。
  - **预留时序**：`job-queue` 在 `runCoordinator` 首个 `await` 与 worker 认领之前同步触发 `onJobActive`（覆盖新启动与崩溃恢复的全部未结算 BV），runner 首行也同步自保单项预留，item 在 runner `finally` 释放单项；`onJobSettled` 严格在 `isJobSettled`（job 终态且无 `pending/running` 项）时触发一次（coordinator 收尾、`cancelJob` 及 `ensureLoop` `finally` 兜底），全量清账该 job 剩余预留（覆盖 fatal 排空项）。`cancel_batch`/`get_progress` 在 `running>0` 时不手工撤预留，协作式 abort 期间不会被 poll 重捡。`start_batch` 在 `watch.running===true`（有轮询正在运行）时返回 `CYCLE_RUNNING` 不启动新批。
  - **结果回写 `recordBatchOutcome`**：成功写笔记或评估未收录（`mode:'skipped'`）写 `knownBvids` 并清该条失败记录；普通失败严格复用 `watch` 口径——**仅显式 `retryable:false` 判硬失败死信**，未带 `retryable` 的失败按软失败走 1h/6h/24h 退避（满 4 次才死信）；取消/abort、`EDITORIAL_MODEL_CALL_BUDGET_EXCEEDED`、`AUTHORIZED_ROUTE_CHANGED`、`JOB_FATAL_ABORTED` 不记失败惩罚。条目带 412/429 风控码时触发 `noteStop`（无 `retryAfterMs` 时保守给 10 分钟冷却）。未传 `sourceId` 的显式 items 按本地收藏夹 `entries` 反查归属文件夹。
  - **dryRun 并发安全**：批次条目恰在 `runCycle({dryRun:true})` 执行期间收尾时，`recordBatchOutcome` 将真实结果压入 `pendingBatchOutcomes`（不碰 state、不写盘）；`runCycle` 前快照 `state`/`holdUntilMs` 且 dryRun 自身 refresh 撞 412/429 不调 `noteStop`，`finally` 先清 `inRunCycle/runCycleDryRun`、回滚 dryRun 内存快照，再统一重放真实结果并一次 `force:true` 落盘（`!dryRun || hadDeferredBatchOutcomes`），保证 dryRun 自身副作用零落盘而真实批次结果与冷却零丢失。
- **`bili_notes.poll` 动作扩展（参数面全部写入 `additionalProperties:false` schema）**：
  - `action` 枚举 `cycle`（默认，原行为不变）/ `plan_batch` / `start_batch` / `get_progress` / `get_result` / `cancel_batch` / `advance_batch`。
  - **`cycle` 默认 `maxDurationMs` 从 480,000（8 分钟）降为 `180,000`（3 分钟）**（显式传参范围仍 1,000–86,400,000），使单次阻塞低于宿主提示词缓存 ~5 分钟 TTL 下界；工具描述、`WORKSPACE_GUIDANCE` 删除了旧的「一次设 30–60 分钟 maxDurationMs 推进整批」建议，改为引导大批量用后台队列 + 短步推进 + 分页取结果（减少超 TTL 重付与整片 `inspect`）。原有 `skipsCursor`/`baselineCursor` 只读缓存翻页（TTL 10min，绝不重跑 `runCycle`）与 `limit` 1–99 代码校验保持不变。
  - `plan_batch`：只读确定性计划（复用 `planWatchFolder` 排除已有笔记/退避/死信，跨夹去重，`detectTemplateId` 映射 `templateId`；刻意绕开 `planWatchCycle` 的 99 上限与 `rules.maxPerRun` 乘法夹逼，`batchLimit` 精确卡条数并计 `skipsByReason.LIMIT`；另排除其它在跑批次的 BV 计 `BATCH_IN_FLIGHT`）。返回 `plannedCount/totalCandidates/skippedCount/skipsByReason/deadLetters`（默认截断展示，`deadLettersTotal` 给总数）/`planHash/limit/truncatedByLimit`/`assessmentTotals`；`items` 预览默认 50 条（`itemsLimit` 1–200）。全程不写状态、不调模型。
  - `start_batch`：传显式 `items`（最多 1000 项，每项 `bvid` 严格校验 `/^BV[0-9A-Za-z]{10}$/` 防脏字符串触发搜索管线，非空 `templateId` 校验模板 id 正则；内部按 `bvid` 去重）或不传 `items` 按确定性计划启动（计划为空返回 `{ ok:true, status:'empty', jobId:null, ... }` 不建空 job）。`job-queue` 内同样按 `bvid.trim()` 去重。幂等规则：**显式 `idempotencyKey`** 严格幂等（命中同键已有 job 返回其 `jobId` 与 `deduplicated:true`，命中终态时文案提示 `get_result` 或 `forceNew:true` 另起），工具层优先走该幂等命中；**省略 `idempotencyKey`（自动派生 key = 排序 BV + `planHash`）只对非终态 job 去重**并跳过其它在跑批次 BV（无 key 时重叠跳过返回 `skippedInFlightCount` 与 `inFlightJobIds` 供直接跟踪原作业）——取消或跑完后按同计划重新 `start_batch` 会正常新建作业，不会误拿已取消的旧 job。立即同步落盘后后台启动、本调用毫秒级返回 `{ ok:true, jobId, status, total, deduplicated, hint, nextAction, ... }`。
  - `get_progress`：返回 `counts/progress/activeBvids/recentDone(≤5)/recentFailed(≤5)/failedByCode/时间戳/error` 等轻量字段，**不含全量 `items` 数组**（实测 200 项完成态 <8KB）；`waitMs` 0–30,000（**默认 20,000ms 长轮询**，任一 `commitChange` 立即提前唤醒，未结算时支持等待，`signal` 中止立即退出）。
  - `get_result`：`limit` 1–200（默认 50）、`cursor`（整数或非负数字字符串，直接回传 `nextCursor` 即可）、`itemStatus` 可选过滤（非法返回 `INVALID_ITEM_STATUS`），返回精简条目与 `jobStatus/total/nextCursor/hasMore`；非终态时附 `hint` 提醒分页偏移可能变动、建议终态后分页。
  - `cancel_batch`：取消未完结 job，已完成 `done` 保留不重置，终态幂等（重复调用 `alreadyFinished:true`）；`advance_batch`：有界时间片 `pumpJob`（`maxDurationMs` 默认 30,000ms，范围 1,000–120,000ms，硬低于缓存 TTL），返回同 `get_progress` 形状的进度摘要。
  - **输出 schema 与生命周期**：`poll` 使用独立 `pollOutputSchema`（兼容 `status` 为字符串、`startedAt/finishedAt/error` 为 null，完整保留 `watchOutputSchema` 原字段），所有新 action 返回值经测试逐项校验通过 schema。`plugin/index.js` 卸载 effect 中在 `watch.dispose()` 后调用 `orchestrator.disposeBatchQueue({ cancel:false })`，安全落盘不挂起进程。

### F2 插件侧 Retry-After 退避

- `model-runner.js`：`safeFailure` 把 `providerRetryAfterMs/retryAfterMs` 等重试键放在最前保留（键数上限 24），防止排在第 21 位的退避字段被 16 键截断丢失；`numericHint` 只接受有限正数的 `number` 或非空数字字符串（拒绝 `true` 被 `Number()` 变成 1ms、数组/对象与空白串）；`transportHints` 用 `firstNumericHint` 遍历候选取第一个有效正数，避免垃圾字符串 `providerRetryAfterMs:'soon'` 通过 `??` 遮蔽合法后备 `retryAfterMs`；同时保留 `providerRetryAfterMs` 与 `retryAfterMs` 两个字段。
- `editorial-selfheal.js` `retryDelayMsForFailure`：返回 `max(localBackoffMs, ...upstreams)`；上游提示上限 `MAX_UPSTREAM_RETRY_DELAY_MS` 从 120,000 提到 **300,000 ms（5 分钟）**——对 ≤300s 的常见 Retry-After（含实测 60s 与 120–300s）完整服从、不再被旧 30s 截断；**如实说明**：对 >300s 的病态超长提示仍按 300s 封顶（防单 worker 无限期挂起拖垮整批，此折衷经独立复核确认接受）。等待走 `sleepWithSignal` 可中止。
- `orchestrator.js` `askJson` 同路由瞬时重试：本地退避保留指数+抖动，与上游提示取 max 后睡眠；**睡眠结束后复查 `canStartRetry()`（`!signal?.aborted && Date.now() - startedWallMs < timeoutMs * 1.5`）**，若上游长冷却已把阶段推过 1.5× 超时窗口或收到中止，直接返回 `buildFailure(failureFields, false)`，不盲发下一次模型调用（正常 60s 退避远小于 synthesis 240s 的 360s 窗口，不误杀）。

### 测试、三轮独立审查与隔离验证

- `npm run verify` **6/6 全绿（exit 0）**：单测 **930 pass / 0 fail**（`0.15.1` 的 895 + 净增 35：`opt-job-queue` 11 项、`opt-f2-retry-backoff` 7 项（原 3 + 新增 4）、`opt-s5-queue-tools` 17 项）；`client-smoke` PASS；`interaction-smoke` 130 pass / 0 fail；真实 Chrome `browser-smoke` 141 pass / 0 fail；`check-size` PASS（未改 `client.js`）。`npm run typecheck` exit 0。
- 新增 `plugin/tests/opt-job-queue.test.mjs`（队列确定性/恢复/取消/长轮询/致命错误/幂等/坏文件容错 11 项）、`plugin/tests/opt-f2-retry-backoff.test.mjs`（真实 1.2s 墙钟间隔、21 键末位字段保留、60s/300s 注入 sleep 精确断言、垃圾字符串与布尔/数组遮蔽回退、睡后窗口复查不再盲发等 7 项）、`plugin/tests/opt-s5-queue-tools.test.mjs`（7 种 action 的 schema 校验、计划只读与去重、立即返回与幂等、200 项进度 <8KB、分页游标、取消保留 done、与 `runCycle` 预留互斥、真实 `orchestrator.run` 端到端落盘与零模型复跑，及 F1-9..F1-16 审查回归共 17 项）。更新 `poll-budget.test.mjs`（默认预算断言 480000→180000）与 `opt-editorial-modules.test.mjs`（F2 上限断言 120s→300s 并补 300s 不截断断言）。
- **三轮独立只读审查闭环**：
  - 第 1 轮报 2 项阻断（B1 预留时序/fatal 排空/恢复未预留三漏洞；B2 `retryable` 缺省被强转 false 致一次软失败进死信）+ 5 项建议修（S1 dryRun 丢弃批量结果与 412 冷却；S2 取消提前撤预留；S3 显式 bvid 未校验格式；S4 在跑批次重叠与自动幂等键命中已取消 job；S5 120s 截断与 `??` 垃圾值遮蔽）——全部修复并补测试，期间又发现并修复了「快 settle 快败测试自身的 `folderKey` 反查 `sourceId` 缺失」问题。
  - 第 2 轮独立复核员确认 B1–B2/S2–S5 主路径闭环，另抓出 1 项新阻断（N1：S1 的补写 flush 会把 dryRun 自身 `noteStop` 写入内存 `state.holdUntilAt` 的 412 副作用顺带落盘）+ 2 项建议修（N2：取消后崩溃或 `dispose({cancel:true})` 留下 `running:1` 终态僵尸 job 每次白等 20s 且二次 cancel 清不掉；N3：`numericHint(true)` 经 `Number` 变 1 遮蔽 45s 退避）及 C1–C3 可用性建议——全部修复并补 F1-15/F1-16/F2 新回归。
  - 第 3 轮独立聚焦复核员代码核查 + 临时目录实测确认 N1/N2/N3 与 C1–C3 全部闭环，**无新增阻断或建议修问题**，并明确接受 300s 上游封顶为合理工程折衷。
- 端到端与隔离验证：
  - `plugin/scripts/verify-s3-contract-e2e.mjs` 复跑 PASS，面板 `list_notes`/`bootstrap` 形状兼容断言仍为 `true`（实测记录 `docs/verification/s3-contract-e2e-0.16.0.json`）。
  - A6 `plugin/scripts/verify-isolated-install.mjs` **PASS（exit 0）**：`version=0.16.0 files=71 statusBytes=4444 statusUnderSpill=true settingsGetBytes=874 listNotesCount=50 prodSettingsUnchanged=true prodKbUnchanged=true prodLocalMtimeUnchanged=true`，未安装生产 `desktop` profile、未重启 DSH。
- 安全边界：全程未重启 DSH、未杀进程、未改生产 `settings.json` 或模型策略字段，生产数据根只读未写。用户维护窗口安装与验收步骤见 `docs/analysis/s0-user-runbook-2026-12-27.md`。

## [0.15.1] — 成文提示共享指南去重、长材料分块 map-reduce 与逐块断点续跑、字幕引文模糊对齐告警与局部 diff 重试（2026-12-28 00:55，本机构建，未推送 main、未发 Release；代码提交 `a3ffd87`）

### 范围说明（S4 收尾：E1 安全子集 + E2 + E3；E4/E5 已在前序版本落地）

- 对应 `optimization-plan-2026-12-27.md`（v2.1）S4：**E1** 按清单预先批准的回退分支采用「**共享常量去重 + 无损社区去重**」安全子集（**不做未经验证的强制单模板注入**，保住 `auto` 模板多样性 100% 不下降）；**E2** 字节预算分块 + map-reduce + 逐块 checkpoint 断点续跑；**E3** transcript 引文保守模糊对齐 + 显式 warning + 局部 diff 重试；**E4**（ASR 磁盘缓存与逐块断点）已在 `0.14.7` 接入生效；**E5**（tier/提示词语义门禁）已在 `0.15.0` 按清单归口建议落在设置工具权限层。至此 S4 全部条目闭环。
- 提示词模板默认常量文本、用户自定义模板、`templateHash` 均未改动（模型/tier/提示词指纹语义不变）。

### 行为变更与机制

- **E1 共享指南去重与无损社区去重**：
  - 当 `templateChoice: 'auto'` 拼接 7 套模板指南（`templatePrompt`）时调用 `template-prompts.js` 的纯函数 `dedupeTemplateGuidePrompt`：把 7 套里重复的 `NOTE_BASICS` 与 `NOTE_DEPTH_RULES` 共享段提取到开头**只输出一次**，7 个 `===== 模板 id：xxx` 标题块与每套独有指南全部原样保留、顺序不变。实测模板指南块从 **24,870 字符降至 14,555 字符（每次成文省 10,315 字符 / -41.5%）**（单次 synthesis 输入随之约省 ~3K token，且保持全部模板体裁可见）。
  - assessment 与 synthesis 提示渲染传 `dedupeExactCommunity: true`：仅对**完全相同文本**的弹幕/评论做无损折叠（保留首行原 `id`/`time`/`text`/`likes`，绝不改写文本、不做 Top-N 截断）。刻意不直接调用 `sources.dedupeNoise`（它会剥掉 `id/time` 并截断，破坏证据 id 契约）；`pack` 原数组保持不变，因此即便模型引用了被折叠行的 `id`，`resolveEditorialEvidence` 仍能在原 `pack` 中按 id 找到原文核验（不会误拒）。
- **E2 超长材料 map-reduce 与逐块原子 checkpoint（借鉴 BiliNote `request_chunker.py` 思路的本地实现，零外部服务）**：
  - 触发条件：`planMaterialChunks` 估算 `{transcriptRows, danmaku, comments}` UTF-8 字节超过阈值（默认 `DEFAULT_CHUNK_THRESHOLD_BYTES` **96 KB**，可用非模型配置 `editorialChunkThresholdBytes` 调整；默认单块预算 `DEFAULT_CHUNK_MAX_BYTES` **64 KB**，可选 `editorialChunkMaxBytes` 调整，硬顶 **128 KB**）才启用。正常长度视频**完全走原单次成文路径**（不改一次调用、不增加模型调用次数）。
  - 预算护栏：`remainingRunBudget = maxModelCallsPerRun - runModelCalls`；**只有 `remainingRunBudget >= 2` 且计划 map 块数 `<= maxMapCalls`（`min(12, remainingRunBudget - 1)`）** 才进入分块——否则（例如剩余预算只有 1 次）回退非分块单次成文，避免把宝贵预算浪费在 map 块上导致 reduce 必死。所有 map 与 reduce 调用全部经过 `askJson`（统一执行模型策略租约 `verifyModelPolicyLease`、硬预算 `runModelCalls`/`batchUsed` 预留、熔断、审计 `model-calls.ndjson`、超时与失败分类），绝不绕过授权与预算。
  - map 阶段：按字幕行连续切分不重叠主区间（单行超预算独占一块、绝不从行中切断；`contextBefore` 仅作相邻衔接参考单独标注），每块用精简提取 prompt 输出 `{claims:[...]}`；`mapCheck` 只保留能在本块（含 overlap 行）真实通过 `resolveEditorialEvidence` 校验的证据，保留原始 `id` 与逐字 `quote` 供 reduce 与全量复核。
  - 原子 checkpoint：每块成功结果以 `.tmp` → `rename` 原子落盘到 `local/synthesis-checkpoints/<bvid>/`；`ckMeta` 绑定 `bvid/part/provider/model/tier/templateHash/chunkIndex/chunkContentHash`（内容哈希只含实质材料与模型配置、**不含可变 `warnings`**，跨重启/重试稳定）。进程崩溃、超时或后续块失败时已完成的块文件**保留不删**，下次进入 map-reduce 时同 `ckMeta` 命中直接复用、**不再调用对应块模型**，只补跑未完成块。笔记成功提交时在与 `clearEditorialDraft` 同一个 `runSerialized` 提交锁内调用 `clearSynthesisCheckpoints` 清理该 bvid 全部断点（非分块成功路径同样清理历史残留）。
  - reduce 阶段：`dedupeMapClaims` 按规范化文本确定性合并去重各块候选 claim（合并 evidence 并去重、保留原顺序，不做无依据文本拼接），放进 `{ ...pack, transcriptRows: [], mapClaims, danmaku: slice(0,200) }`（弹幕留 200 条样本、**热评 `comments` 保留**供模型补充社区旁证与冲突）。渲染证据 JSON 附带 `mapClaimsNote` 说明其含义；最终 `checkSynthesis` **仍在完整原 `pack` 上**逐条运行 `mapEditorialDraft`（`matchSubtitleQuote` 规范化唯一子串回映真实原文与起止秒数）与 `validateTemplateData`——checkpoint 或 map 结果里的任何幻觉引文/id 都无法写进笔记。
- **E3 字幕引文对齐、部分修复保留与局部 diff 重试**：
  - `repairSynthesisDraft` 显式传 `transcriptRows` 与 `matchTranscriptQuote`（对接 `matchSubtitleQuote`），`repairDraftEvidence` 对 `transcript` 失败证据先规范化唯一精确对齐、再保守模糊对齐（阈值 ≥0.85、种子行 trigram/bigram 粗筛 + ≤150 窗口预算/claim 与全局 1500 窗口上限、相似度与次佳窗口 margin 约束），命中后取**原字幕逐字原文片段**且必须 `checkEvidence` 通过才接受；**绝不虚构引文、绝不静默丢弃不可修复的 transcript 证据**。整篇修复或部分修复被采用时均输出告警：`EVIDENCE_QUOTE_REPAIRED`，若发生模糊对齐额外附 **`QUOTE_FUZZY_ALIGNED_TRANSCRIPT`**（可审计）。
  - `askJson` 支持**部分修复成果保留与去重计数**：局部修复即使因其它 claim 未过而暂未整篇通过，也更新 `lastDraftRaw` 供后续局部合并与草稿落盘使用；用按 **`claimIndex + 证据签名`** 维度去重的账本只把新发生的净变化计入 `healStats.quoteRepairs`（先按 claim 内配对「减少+新增」替换再算纯丢弃 `quoteDrops`），避免多次重试重复计数、避免跨 claim 引用同一热评或收敛到同一目标句时碰撞/误报为 drop（专项测试钉死两个不同 claim 收敛到同一 `T0` 时 `quoteRepairs=2, quoteDrops=0`）。
  - **局部 diff 重试（`buildLocalDiffRetry` + `askJson` `buildRetryPrompt` 钩子）**：仅当 `lastErrors` **全部**以 `claims[` 开头（纯 claim 级错误，不含 `title/overview/templateData` 顶层错误）且能提取非空失败下标时启用（否则回退原有完整重试提示）。上下文用失败 claim 的 `text`/引文 bigram 相关性筛选最多 30 行字幕窗口（bigram 零命中时按全片均匀间隔抽 30 行而非只取开头 30 行）+ 失败 claim 引用的 `id` 对应评论/弹幕（经 `buildClaimPatchRetryContext` 压缩，预算 `maxChars:30000`），并配**专用纯局部修复 `system`**（明确只输出 `{"targetIndices":[...],"claims":[...]}`，不诱导模型输出完整笔记 JSON，也不重发 7 套模板指南）。
  - **防错配合并护栏（两轮独立审查重点验证）**：仅当 ① 响应带 `targetIndices` 且其长度等于 `claims.length`、每项都属于允许槽位集合，或 ② 未带 `targetIndices` 且 `claims` 条数恰好等于允许槽位数（严格按允许槽位顺序对应）时才调用 `applyClaimPatch` 合并，且 `cleanPatch` **只传 `targetIndices?` 与 `claims`**（不透传 `title/overview/templateData/conflicts`——基础模板的标题、导语与结构不被局部修复改动）；否则（例如模型无视局部格式返回完整 N 条草稿且无 `targetIndices`）**不合并，直接把响应当完整草稿走完整 `check`**。合并后仍必须通过完整 `checkSynthesis`（全量引文回映 + 模板 schema 校验）才返回成功。`askJson` 内 `currentSystem`/`activePatchPlan` 在每次构建重试前统一重置，局部重试遇 transport 重试时保持同一三元组重发配对一致；每次进入局部重试在运行 warnings 记 `LOCAL_DIFF_RETRY`。

### 测试与两轮独立审查

- `npm run verify` **6/6 全绿（exit 0）**：单测 **895 pass / 0 fail**（0.15.0 的 884 + 净增 11）；`client-smoke` PASS；`interaction-smoke` 130 pass / 0 fail；真实 Chrome `browser-smoke` **141 pass / 0 fail**；`check-size` PASS（未改 `client.js`）。`npm run typecheck` exit 0。
- 新增 `plugin/tests/opt-s4-orchestration.test.mjs`（11 项离线编排测试）：E1 共享段计数 ==1 且 7 模板全保留+无损去重、E3 模糊漂移零重写修复 + 告警码 / 编造引文拒绝修复且不静默丢弃、E3 局部重试 prompt 大幅缩小且兄弟要点原样保留、E2 长材料 map-reduce 消费 `mapClaims` 并提交后清理 checkpoint、E2 最后块失败保留前序 checkpoint 且换全新 orchestrator 实例后**只补调 1 次 map 模型**续跑成功；以及审查回归反例（无 `targetIndices` 完整草稿不错位混合、混合越权 `targetIndices` 拒绝整包合并、部分 fuzzy 修复计数/告警保留且收敛同目标 `quoteRepairs=2/quoteDrops=0`、剩余预算 1 次时跳过 map-reduce 完成单次成文）。
- **两轮独立只读审查闭环**：第 1 轮复现并报告局部合并错配（`[C0,C1,FULL_C0]`）、部分修复计数/告警丢失、低预算强制分块 3 项「建议修」；修复后第 2 轮复核确认主路径全部通过，另指出统计去重跨 claim 副作用与 `#1b` 测试判别力可加强——已改为按 `claimIndex` 维度账本 + 过滤前替换配对 + 纯 `claims` patch + 高判别力反例测试，精确测试验证通过。

## [0.15.0] — 工具返回契约 D1–D9 与 E5 语义设置门禁（2026-12-28 00:32，本机构建，未推送 main、未发 Release；代码提交 `4b29680`）

### 依据与定位（S3 D1–D9 + E5，按已拍板 v2.1 方案）

- 对应 `optimization-plan-2026-12-27.md`（v2.1）S3 与 E5。**收益口径诚实定位**：v2.1 评审已实测上下文 `tool/result` 超 spill 阈值部分只占 **7.3%** 且主体是 Agent 主动 `inspect` 输出，因此 S3 **不承诺 100–175M cacheRead**——直接瘦身预估 **15–40M cacheRead（4–10%）**；更大价值在正确性（消除半截拼接非 JSON、消除「只看到 19 条笔记」的决策盲区与 7 次 `list_notes` 字符串 filter 静默失效）与减少重复劳动（降低截断/spill 落盘与 O(N) 读笔记）。减少步数与 `inspect` 次数的大头留给后续 `0.16.0` F1 队列，`poll` 默认预算时长本次未改（仍在 F1 调整）。
- 面板兼容性硬保证：所有新返回结构只走 Agent 工具路径（`library` 内部传 `agentView:true` 到 `dispatchAction`，以及 `bili_notes.status`/`settings`/`poll` 工具本身）。**面板 HTTP 路由与 `client.js` 一行未改**（`client.js` 全文无 `agentView`，`panelListShapeLegacy`/`panelBootstrapUnchanged` 在端到端脚本实测为 true）。

### 行为变更（用户/Agent 可见）

- **D2 `library.list_notes` filter 真正生效 + 游标分页 + 摘要投影**：
  - `payload.filter` 支持**字符串**（匹配 `BVxxxxxxxxxx` 时按 bvid 精确过滤，其余非空字符串按 `query` 关键词过滤；修复此前 `http.js` 只认 `isPlainObject(payload.filter)` 导致 Agent 传字符串 bvid 被静默丢弃、7 次返回全库的 bug）或**对象**（`store.listNotes` 新增 `bvid` 不区分大小写精确匹配、`bvids` 数组集合、`templateId` 过滤，保留原 `template/demo/pending/query/collectionId`）。浅拷贝 `filter`，不再原地污染调用方对象。
  - Agent 路径返回 `{ notes, total, limit, cursor, nextCursor, hasMore, returned, compact, noteCount }`：`limit` 默认 **50**（1–200，非整数/越界返回结构化 `INVALID_LIMIT` 错误码绝不抛异常）、`cursor` 为非负十进制偏移量字符串（非法返回 `INVALID_CURSOR`），下一页把 `nextCursor` 原样传给 `payload.cursor`。`total` 是匹配总数，`noteCount`/`returned` 是本页条数。默认只回摘要字段（`id/title/template/templateId/templateVersion/createdAt/updatedAt/collectionIds/titleSource/demo/bvid/overview` 前 200 字），不含 `body/claims/templateData`；`includeBody:true` 可显式取原文页（省略 `compact` 键）。未分页后端路径由 `tools.js` 做本地 `bvid` 过滤与切片兜底。`store.listNotes` 返回值仍为数组（未改 store 层返回类型）。
- **D1 `renderJson` 可解析摘要兜底（永不报错码、永不半截文本）**：`renderJson` 先输出完整 `JSON.stringify`；仅当渲染文本超过内部解析安全预算（20,000 字符，低于宿主 ~24,847 spill 线）时改为**可解析 JSON 摘要对象**（`{ ok, action?, truncated:true, originalChars, summary:{ scalars, counts, nestedCounts?, previews }, hint }`），带三档缩减（所有动态键名截断、键数受限、`action` 截 120 字）+ `minimalRenderSummary`（固定键无动态键的最终最小兜底）+ 非 plain object（顶层大数组/字符串）专用 `buildNonObjectRenderSummary`。独立复核实测极端输入（30KB `action`、25×2000 嵌套键、25×1000 顶层键、60KB 字符串、200×5KB 键对象）渲染结果最大 **2,523 字符**且 100% `JSON.parse` 成功、`truncated:true`；循环引用仍返回合法 JSON 的 `RENDER_FAILED` 错误对象。正常小对象原样不变。
- **D3 `library.get_note` `payload.fields` 投影**：支持 `'meta'|'outline'|'claims'|'body'` 的非空数组或单字符串（去重保序，非法返回 `INVALID_NOTE_FIELDS`）。投影后仍保留 `note` 键、`note.id`、`revision`（乐观锁读改写不断链）、`noteFile`/`editable`：
  - `meta`：元信息 12 字段（`id/title/titleSource/overview/template/templateId/templateVersion/source/createdAt/updatedAt/demo/collectionIds` 存在项）+ `claimCount/anchorCount/referenceCount` 三个计数，不含 `claims/anchors/references/templateData/body`；
  - `outline`：`meta` 全部 + `templateData` + 精简 `claims`（`{id,text,unresolved}`）；
  - `claims`：`id/title/claims`（完整含证据）+ 可选 `divergence`；
  - `body`：`id` + 存在的 `title/templateData/overview/body/anchors/references/divergence/sources/citationIndex/pending`（组合 `['meta','claims','body']` 近似全文但按组裁剪）。
  - 未传 `fields`（`tools.js` 与 `http.js` 均不加 `fields` 键）返回原完整 note。
- **D4 `settings.get` `sections` 按需读取 + 模型目录 30s TTL 缓存**：
  - `sections` 非空数组，枚举 `settings/editorial/catalog/templates/all`（非法返回 `INVALID_SETTINGS_SECTIONS`）。默认 `["settings","editorial"]` 返回 `settings` 与 `editorial.settings`/`editorial.capabilities`（含 `stages` 路由可用性、实际 provider/model/reasoningEffort、templateHash），**不含模型目录与提示词全文**；传 `["catalog"]` 在 `editorial.catalog` 回宿主模型目录与各模型 `reasoning.efforts`（只含所请求块），`["templates"]` 回 `editorial.templates` 默认与生效提示词全文，传 `["all"]` 恢复旧版完整形状。`includeSettings:true` 的 update 回执改为不带目录/提示词全文的精简 `editorial`。
  - `model-profiles.js` `discoverEditorialModels(ctx, { cache=false, cacheTtlMs=30000, forceRefresh })`：默认 `cache:false` 直调行为不变；`editorialRuntimeInfo` 默认传 `cache:true`（`cacheCatalog` 可关）以 `WeakMap` 按 `ctx.llm` 引用隔离缓存（不串不同模型上下文实例）、并发在飞 promise 合并、**只缓存成功目录**（失败/异常立即剔除下次重试），导出 `clearEditorialModelCatalogCache()`。`editorialRuntimeInfo` 新增 `includeCatalog`（false 时完全不调用目录加载）与 `includeTemplates`（false 时不返回提示词文本但保留 `hash/usesDefault`），默认 `true/true` 保持 HTTP `get_ai_settings` 与面板返回形状不变。
- **D5 工具 `status` 默认轻量心跳 + 诊断按需 + 10s 依赖缓存**：默认返回保留 `deps`、`missing`、`gates`、`scope`、轻量 `settings` 与 `templates` 摘要、`watch.selection`（**`selection` 字段与原契约逐字节一致**；`watch` 只含轻量标量与 `selection`，无重 `folders`/`rules`）、`snapshots` 只含 `totals`/`count`（不展开全部 manifest `items`）；传 `diagnostic:true` 展开完整 `watch`（`getStatus()` 默认 20 键完全不变，`getStatus({selectionOnly:true})` 为 13 键视图）与全部快照 `items`；`depsProbe` 在工具闭包内做 **10s TTL 缓存**（与 `http.js` 既有 10s depsCache 同节奏），`refreshDeps:true`（配合 `diagnostic:true`）可强制重探。叠加 `0.14.7` 已加的 `summarizeSnapshots` 10s 缓存，消除反复扫描 manifest 与状态返回超 spill。
- **D6 Agent 最小 `bootstrap`**：`library` 的 `bootstrap`/`refresh` 传 `agentView:true` 走 `buildAgentBootstrap()`：返回 `{ ok:true, minimal:true, mode, updatedAt, counts, notes(前30条精简摘要), notesTruncated, collections(精简归属字段无 entries 大数组), collectionsComplete, templates(精简元数据), settings, watch:{ ok,enabled,running,nextRunAt,lastCycleAt,selection }, snapshotTotals, warnings, hint }`。不调用 `mirrorCollectionIndex`（**Agent 读 bootstrap 零目录镜像写盘**）、不调用含逐条读 note 的模板使用统计。面板路径仍返回完整 `buildBootstrap()`（含原键、无 `minimal`）。
- **D7 `enrichWatchResult` 与 `poll` 精简及 `watch-state` 按批落盘**：
  - `enrichWatchResult` 优先从 `store.listNotes()` kb 摘要取 `templateId`（`toNoteSummary` 与 `store.normalizeSummary` 已补 `templateId` 字段，`store.readKb` 对旧 `kb.json` 缺字段条目按既有派生字段机制一次性从规范 note 补全并驻留 `kbCache`），仅在摘要缺键时回退 `getNote`，消除热路径 O(N) 打开笔记文件；`templateUsageCounts` 同样优先走 `templateId` 索引。
  - `poll` 返回 `skipsByReason`（`watch.js` 新导出纯函数 `summarizeWatchSkips` 统一实现，计数降序同计数按码点排序）与 `skipsTotal`（**始终全量聚合**，不受分页影响），`skipped` 与 `baselineSkipped` 分别按独立参数 `skipsLimit`/`baselineLimit`（默认各 50，1–500）与独立游标 `skipsCursor`/`baselineCursor` 分页，各带独立 `skipsNextCursor`/`baselineNextCursor`/`...HasMore`。
  - **只读缓存翻页（防副作用重入）**：显式传非空 `skipsCursor` 或 `baselineCursor` 时**只读最近一次 `poll` 的内存缓存切片**（闭包缓存 TTL 10 分钟、按 `sourceId` 隔离、两数组各上限 10,000 条），**绝不重新执行 `watch.runCycle`**；无缓存/超时返回 `POLL_CURSOR_CACHE_MISS`（`retryable:false`）。不带游标的新 `poll` 才真正跑轮询并更新缓存。`poll` 输入 schema 与描述已同步（`additionalProperties:false` 下参数已登记）。
  - `watch-state.json` 在 `runCycle` 主循环期间合并落盘：距上次真实写盘 ≥300ms（`WATCH_STATE_FLUSH_INTERVAL_MS`）才写一次，其余置脏跳过；内层 `finally` 在 `ABORTED`/`TIME_BUDGET`/异常/正常结束时一律 `force:true` 强制同步落盘（进度零丢失）；`dryRun` 绝不写文件；非轮询的规则/勾选更新与 tick 合并推进 `autoGridAt` 处保持立即 `force:true` 写盘。
- **D8 `templateId` 索引**：`contracts.js` `toNoteSummary` 新增 `templateId`（非空字符串或 `null`），`store.js` `normalizeSummary` 同步保留（避免 `readKb`/`writeKb` 洗掉字段），并接入 `readKb` 一次性派生字段补全缓存。
- **D9 + A3 + A4 指引（辅助定位）**：`WORKSPACE_GUIDANCE` 与工具描述更新——引导用 `filter`/`fields`/`sections`/`cursor` 精确取数、优先读 `total`/`skipsByReason` 聚合字段，**不要整片 `inspect` 大对象或 `slice` 拼接半截 JSON**（明确说明工具默认小结构是主力、提示词只是辅助）；新增 A3 会话锁定模型与思考等级、不可用时等待/如实报告而非换模型；新增 A4 预计 `<10` 步短任务不开 worker、并行 worker 压在账号限流上限内、遇 429 尊重退避。**全部既有安全指引锚点原样保留**（测试断言验证）。`poll` 旧的 30–60 分钟 `maxDurationMs` 推荐语与预算默认值留给 `0.16.0` F1 队列统一改造。
- **E5 语义约束变更门禁（`tier` 与提示词，防 R6 误改重演）**：`model-policy.js` 新增 `SEMANTIC_SETTINGS_CONFIRM_REQUIRED`、`protectedSemanticFields`（固定顺序识别 `editorial.synthesis.tier`、`editorial.assessment.prompt`、`editorial.synthesis.prompt`；`assessment.threshold` 作为常规旋钮刻意不拦并注释理由）与 `semanticConfirmationVerdict`（**只读顶层 options 的 `confirmSemanticChange===true` 和 `userIntent`**，要求 `userIntent.trim()` ≥6 字，审计截断至 500 字；塞在 `patch` 内的确认字段无效且会被白名单拒绝）。在 `bili_notes.settings` `action:"update"` 工具路径中紧接 `protectedModelPolicyFields` 拦截之后、`applySettingsPatch` 之前执行：未确认整包拒绝返回 `SEMANTIC_SETTINGS_CONFIRM_REQUIRED`（`requiresUserConfirmation:true`，**0 字段落盘**）并写 `model-policy-audit.ndjson` `kind:'semantic-policy-denied'`；确认通过后保存成功写 `kind:'semantic-policy-confirmed'`（含 `userIntent`、`fields`、真实 `persisted`）。**面板 HTTP `set_settings` 路径完全不受影响**，用户本人仍可在设置页直接改 `tier`/提示词。`WORKSPACE_GUIDANCE`、工具描述与 schema 已同步这些参数。

### 测试、端到端实测与独立审查

- `npm run verify` **6/6 全绿（exit 0）**：`node --test tests/*.test.mjs` **884 pass / 0 fail**（0.14.7 的 859 + 净增 25）；`client-smoke` PASS；`interaction-smoke` **130 pass / 0 fail**；真实 Chrome `browser-smoke` **141 pass / 0 fail / 0 page skip**；`check-size` PASS（`plugin/client.js` 1,558,371 B，未改前端包）。`npm run typecheck` exit 0。
- 新增测试：`opt-s3-storage.test.mjs`（存储/HTTP/监听/分页/字段/状态/落盘合并 9 项）、`opt-s3-settings-policy.test.mjs`（目录缓存与 sections/E5 纯判定 6 项）、`opt-s3-tools-contract.test.mjs`（`tools.js` 契约与审查回归 10 项）；更新 `agent-control-tools.test.mjs` 同步 D4 默认不带 catalog（新增 `sections:['catalog']` 校验）与 E5 先拒未确认提示词、带确认后成功落盘的双向断言。
- **端到端真链路脚本** `plugin/scripts/verify-s3-contract-e2e.mjs`（走与生产 `index.js` 一致的 `tools.js → manageDispatch → http.js dispatchAction → store.js` 真实链路，60 篇合法种子笔记写入临时根、`finally` 清理）实测 PASS：
  - `list_notes` 默认 **10,993 B**（渲染后 14,077 字符，均低于 24,847 spill 线，`total:60` 不盲区）；字符串 bvid 精确命中 **20 条**（4,625 B）；不存在 BV 返回 **0 条**；两页 50+10 共 60 个唯一 id 无重复。
  - `get_note` `meta` 投影 **675 B** vs 全文 **6,362 B**（-89.4%）；Agent `bootstrap` **6,728 B** vs 面板完整首屏 **62,734 B**（-89.3%）；轻量 `status` **3,358 B**；`settings.get` 默认 **3,165 B**（本测试根配置规模下）。
  - 实测记录存 `docs/verification/s3-contract-e2e-0.15.0.json`；A6 隔离安装验证（`verify-isolated-install.mjs`）PASS exit 0。
- **两轮独立只读审查闭环**：第 1 轮发现 2 项「建议修」——① `poll` 用 `skipsCursor` 翻页会重跑真实 `runCycle` 且 `baselineSkipped` 共享游标卡死；② `renderJson` 在超长 `action`/动态长键/顶层非对象数组下仍可能超 spill。两处均按上述缓存分页与三档固定键兜底方案修复；第 2 轮独立复核员对两类场景的实测与新增回归测试复核确认**全部通过、无新增建议修问题**（并顺手清理一处过时注释与 `cursor:null` 边界）。



## [0.14.7] — 快照规范化指纹与轻量探测复用、评估缓存护栏与 ASR 断点缓存（2026-12-28 00:03，本机构建，未推送 main、未发 Release；代码提交 `af5e929`）

### 依据与落地范围

- 依据 `docs/analysis/token-speed-optimization-2026-12-27.md`（v2.1）与 `docs/analysis/optimization-plan-2026-12-27.md`（v2.1，已拍板）实施 **S0 代码类交付（A6/A7/B0）+ S1（B1–B4）+ S2（C1–C4）**；E4 的 `speech.js` 落盘缓存与逐块断点已一并接入编排生效。S3（D1–D9）、E1–E3/E5 编排接线与 S5-A 队列分别在后续版本落地。
- **安全边界**：全程未重启 DSH、未修改生产 `desktop` profile、未写生产 `settings.json` 或模型策略字段。动手前备份了生产 `local/`（81 文件，逐字节 SHA-256 校验）、`kb.json` 与快照 `manifest` 索引到 `~/.dsh/backups/zhiku-before-v2.1-opt-20261227-1529`。

### 行为变更

- **B1 快照 `contentHash` 规范化（`hashVersion: 2`）**：磁盘实测 40 个多快照 bvid 共 58 对相邻快照，`page.html` sha256 在 58/58 对中都变，`meta.json` 还内嵌 `fetchedAt`/`source.fetchedAt`/`htmlSecurity`/`integrity`/`reason` 与 `capturedAt`。新 v2 `contentHash` 只覆盖实质证据（`subtitles.provenance+lines`、`hot-comments.items`、解压后弹幕 sha256、原片文件 sha256、`meta` 实质四字段 `{title,owner,durationSec,url}`，可选 `hashSeed`），`files` 映射仍保留磁盘真实字节 `{bytes,sha256}` 供完整性校验。提供 `computeStoredContentHashV2` / `manifestComparableContentHash` 对旧 v1 capture 目录重算同一口径哈希实现双读过渡（不改写旧 manifest），`buildManifest`/`writeSnapshotFiles` 支持 `hashVersion:1` 回滚分支。
- **B2 轻量探测比对复用快照**：`snapshot-collect.js` 新增 `probeForReuse` 与 `collectForNoteWithReuse`（复用与全量抓取相同的字幕/热评抓取 helper 与 `settings.hotCommentsLimit`），先拉字幕与热评算 `probeHash`（字幕 `lines` + 评论 `rpid/text/回复文本`，忽略点赞数抖动），与 `(bvid, p)` 最新有效 capture 的 `probeHash`（新 manifest 直接读字段、旧目录从落盘 JSON 重算）比对：一致且未超 TTL（默认 24h，`snapshot.reuseTtlMs` 可调）且未 `refresh`/`forceRefresh` → 直接复用已有 capture 目录与视频备份、**不重下视频、不重写 manifest**，引用经 `attachSnapshotToPersistedNote` 写回笔记（抽帧 `frames.js` 仍按 `note.snapshot.capturedAt` 定位）；不一致、过期或 `refresh` 走完整抓取。探测网络失败时有界兜底：仅在 TTL 内复用并附 warning `SNAPSHOT_PROBE_UNAVAILABLE_REUSED` 与 `probeCode`。`refresh:true`/`forceRefresh:true` 同时穿透笔记旧 `snapshot` 引用前置复用分支。legacy `executeTask` 同步接入。
- **B3 `snapshot.videoBackupMode`**：新增 `'always' | 'on-demand'`（默认 `'always'`，保持现有输出行为不变）；`on-demand` 时默认只抓字幕/弹幕/热评/页面、不下载视频（`videoBackup: {status:'off', code:'VIDEO_BACKUP_ON_DEMAND'}`），显式 `includeVideo:true`/`forceVideoBackup`/`retryVideoBackup` 仍按需下载原片。已接入 `settings-patch.js` 白名单与 `describeSettings`（同时放行 `reuseEnabled`/`reuseTtlMs`/`autoPruneDuplicates`）。
- **B4 重复历史 capture 回收**：`snapshots.js` 新增 `planDuplicateCaptureCleanup` 与 `pruneDuplicateCaptures`（`dryRun` 默认 `true`）。只把同一 `(bvid,p)` 下「非最新、实质哈希等于最新、未被笔记引用、不在 protectedDirs、非符号链接且路径受控、写入超 60s、`complete` 数不少于最新」的历史副本列为候选；每组最新一份永远保留。`orchestrator.pruneDuplicateSnapshots({dryRun})` 从完整 note 读取 `snapshot` 引用（任一读取失败即拒绝清理）并在 `snapshot.autoPruneDuplicates` 开启时以 24h 成功节流 + 失败 10 分钟后退做非阻塞后台清理（timer `unref`，状态与失败码落 `local/snapshot-dup-prune.json`），单次最多清 10 份。
- **C1 `materialHash` 稳定化与读时迁移**：新 `editorial-cache-policy.js` 统一计算 v2 指纹——`danmaku`/`comments` 文本取完整去重排序集合（不截断 Top-N，新增评论仍改变哈希），保留 `provider/model`、`tier`、`threshold`、`policyVersion` 以及 `editorialProfileCacheFingerprint`（含阶段提示词 `templateHash`、思考等级、团队开关）。同时计算旧 `legacyMaterialHash`（`sha256(JSON.stringify(...))` 原公式）与 `legacyFingerprint`；`findAssessment` 未命中 v2 时按 `legacyFingerprint` 查找并在命中后经 `migrateAssessmentFingerprint` 原子改写为新指纹、回填 `fingerprintVersion:2`（保留 `id/createdAt/noteId/updatedAt`，不重算模型、不搅动 LRU），迁移对所有查找（含显式 run）生效以防重算潮。
- **C2 `included` 短路（显式重做穿透 + 排除回收站）**：`orchestrator.run` 新增 `forceRetry`/`forceRefresh`/`refresh`/`explicitRunRerun`（默认 `true`，保留直接调用方原行为）/`trigger` 参数，统一由 `wantsRerunForEditorial` 判定穿透（含 `forceRetry`/`forceRefresh`/`refresh`/`explicitRunRerun` 与文本「刷新/更新/重跑/重新生成」意图）。`bili_notes.run` 显式调用默认穿透（可传 `explicitRunRerun:false` 选择复用）；`watch`/`poll` 自动轮询显式传 `explicitRunRerun:false, trigger:'watch'`。非穿透且缓存为 `included`、`cached.noteId` 经 `store.existsNote` 判定存在（内置排除回收站笔记）时，返回 `mode:'cached', created:false, cached:true, reusedExistingNote:true` 与既有 `noteId/card/notePath/snapshot`（0 次模型调用）。`poll` 的 `refresh` 参数仍只表示「先读一次收藏夹列表」，不误触发重做笔记。`forceRetry` 同时由 `watch` 透传给 `orchestrator.run`。
- **C3 评估存储扩容与索引 LRU**：`MAX_RECORDS` 由 300 提升至 **5,000**；`findAssessment` 改走按 `(bvid,part)` 分桶的内存索引并维护 `lastUsedAt`（LRU 顺序在下一次写盘统一生效，避免缓存命中重写整份 JSON）；按文件 `mtimeMs+size` 维护索引缓存，外部损坏文件立即失效缓存并拒绝覆盖（保持 `ASSESSMENT_STORE_CORRUPT` 保护语义）。
- **C4 单 bvid 终身尝试闸门**：`local/bvid-attempt-gate.json` 记录非短路运行尝试次数（默认上限 `BVID_ATTEMPT_GATE_LIMIT = 12`）。在 included 短路和负面缓存短路之后才检查、真正调用模型前拦截：超限返回 `ok:false, code:'BVID_ATTEMPT_GATE_EXCEEDED', retryable:false`（不消耗模型调用、不写负面评估记录）；`forceRetry:true` 穿透闸门。闸门文件损坏时只告警并返回错误码，不用部分状态覆盖原文件。
- **E4（提前落地部分）ASR 落盘缓存与逐块断点**：`speech.js` `transcribeViaHostSpeech` 支持 `cacheDir`（`resolveTranscriptSource` 传入 `local/asr-cache`），缓存键由 `provider + providerKind + language + chunkSeconds + 音频 PCM 指纹` 决定。逐块 checkpoint 原子写 `.tmp`→`rename`，某块失败保留已完成块（返回 `completedChunks`/`totalChunks`/`resumable:true`）下次续跑，完整命中 `transcript.json` 零转写调用；**命中缓存仍返回完整 `subtitles` 供现有侧车写盘逻辑照常写盘**。允许静音分块返回空字符串文本（与未开缓存的旧行为一致，只有全片 `rows.length===0` 才报 `ASR_EMPTY`），块文本非字符串仍判失败。不传 `cacheDir` 时返回字段与旧版逐字段一致。
- **D5 存储侧提前项**：`summarizeSnapshots(paths, {ttlMs=10000, force})` 加 10s TTL 缓存并在快照写入/删除后自动失效；模块级 S3 用到的纯函数（E1 无损去重与共享指南去重、E2 `material-chunker.js`、E3 transcript 保守模糊对齐与局部 patch 合并、F2 `retryDelayMsForFailure`）已落盘并单测覆盖，编排接线在 `0.15.1`/`0.16.0` 完成。

### S0 可复现度量、隔离验证与场景分解交付

- **A7 度量脚本** `plugin/scripts/audit-metrics.mjs`（纯流式 `7z x -so` + readline 逐行解析，支持 `--cutoff` / `--ledger-lines`）。在 `--cutoff 2026-12-27T14:12:00.000Z --ledger-lines 1213` 下精确复现 22:12 快照基线：**49 会话、2,329 计费步、394,449,567 totalTokens**（cacheRead 387,381,340、input 5,165,584、output 1,902,643）、`ptc-dispatch` 3,857 条 / 76,015,656 B、spill 512 处 / 235,851,337 B、`run` 640 次均 275.9s / `poll` 126 次均 581.5s / `wait_agent` 214 次均 112.2s、账本 1,213 条 / 30,216,126 token / 41.6887 h。上下文 `tool/result` 实测 2,308 条 / 6,418,478 B（与报告 2,309 / 6,418,985 相差恰好 1 条 507 B、时间戳 `14:31:46.656Z` 的迟到 `tool/result`，报告字节扫描时刻实际在 22:31:46.656–22:31:56.084 之间，脚本如实保留 2,308 不凑数）。结果存 `docs/analysis/audit-metrics-baseline-2026-12-27.json`。
- **B0 场景分解** `plugin/scripts/analyze-duplicate-runs.mjs`（产出 `docs/analysis/b0-duplicate-runs-2026-12-27.{md,json}`）：
  - 116 个多 `runId` bvid 对齐账本（1,060 次调用 / 25,907,370 token / 37.84 h），去掉首次 run 后共 **290 个重复 run 事件**（791 次调用 / 20,063,090 token / 30.02 h）。互斥桶：①前次无成功调用 4 次、②显式 force/refresh/重做文本 35 次、③参数/语义变化 58 次、④同参数冗余 193 次（加总与 token 精确校验通过）。
  - **核心发现**：按笔记 JSON `createdAt` 交叉验证，**282/290（97.24%）重复 run 发起时该 bvid 首篇笔记尚未 commit**（多为成文校验失败/超时后重试，而 `ledger.ok` 只表示单次模型 API 成功），仅 8 次（2.76%）是首篇笔记已存在后的重跑。**R6 两批 worker 重做（12-26 15:36/17:18）早于账本第一行（12-27 03:50:35）12–16 小时**，不在账本 1,213 行窗口内，其 1.33 亿宿主 token 损失由后续 E5 语义门禁正交防治。
  - **据此修订收益预估（诚实收窄）**：B2 不依赖笔记引用，重复快照/视频抓取覆盖预估 **75%–92%**（1.04 GB 重复视频下载 → ~0 有场景依据，显式 `forceRetry` 重跑若素材未变也能省快照重抓）；C2 `included` 短路单独只覆盖「run 前已有存活笔记」场景，预估约 **0.3–2.5M token**（原 8–14M 仅作为含 C4 尝试闸门与 C1 迁移在内的合并包络上限保留）；前笔记重试的削减主要靠 B2 + A1 激活 0.14.6 超时死信 + S4 校验/局部修复（E3）。
  - **R9 ASR 重跑推断**：6 个高频 `local_asr` bvid 共 53 次调用中，6 次为首次基线，47 次后续调用推断真重跑 ASR 核心区间约 **7–12 次**（宽上界 47，受同进程内存 materialCache 共享边界影响）；本版 E4 落盘缓存已从机制上消除这部分不确定性。另账本行结果现带回 `legacyFingerprint` 供审计核对。
- **A6 独立隔离验证** `plugin/scripts/verify-isolated-install.mjs`：在 `os.tmpdir()` 临时目录 `npm pack` + 纯 JS ustar 解包（防路径穿越）模拟独立 profile `node_modules` 安装，使用隔离临时数据根（断言所有 `store.paths` 均在临时根内）导入安装后的 `index.js` 并调用工具，前后校验生产 `settings.json`/`kb.json` SHA-256 与 `local/` mtime 零变化，`finally` 彻底清理临时目录。本版实测输出 `PASS isolated-install version=0.14.7 ... statusUnderSpill=true prodSettingsUnchanged=true prodKbUnchanged=true`。
- **外部与手册文档**：新增 `docs/analysis/external-optimization-requests-2026-12-27.md`（S5-B 的 F3–F6 宿主/记忆系统需求单，不承诺外部排期）与 `docs/analysis/s0-user-runbook-2026-12-27.md`（A1–A5 用户维护窗口手册：A1 重启与 remove+add 安装验收、A2 前置 `editorialSettingsActive` 与并发 1→3、A3 会话锁模型、A4 短任务不开 worker、A5 关闭 `fallbackEnabled` 的取舍——均须用户在维护窗口/设置页执行）。

### 独立审查与修复闭环

- 派干净上下文只读审查子代理审查 Stage 1 diff，提出 3 项「建议修」均已修复并在 `plugin/tests/opt-review-fixes.test.mjs` 钉死回归：① 24h 后台清理节流误读 `safeJsonRead` 的 `.value`（实为 `.data`）导致节流失效，已改为读 `.data` 并把成功 `lastRunAt`（24h）与失败 `lastAttemptAt`（10min）分开；② C1 读时迁移原先带 `!wantsRerun` 导致显式 run 漏迁旧负面记录重调模型，已去掉该限制；③ ASR 缓存模式误加单块 `.trim()` 非空校验导致静音段整块失败，已恢复与旧版一致（非字符串判错，末尾统一判 `rows.length===0`）。
- 顺带落实审查边界建议：`probeForReuse` 热评 `limit` 改为与落盘一致的 `settings.hotCommentsLimit`；闸门文件损坏拒绝被部分覆盖；C2 短路补回 `notePath`；保留 `editorial-store` 冲突合并原测试契约不变。

### 测试与验证

- `npm run verify` **6/6 全绿（exit 0）**：`node --test tests/*.test.mjs` **859 pass / 0 fail**（基线 815 + 新增 44）；`client-smoke` PASS；`interaction-smoke` 130 pass / 0 fail；真实 Chrome `browser-smoke` **141 pass / 0 fail / 0 page skip**（9 个 keyboard-only 静态 SKIP 不计通过）；`check-size` PASS（未改 `client.js`）。`npm run typecheck` exit 0。
- 新增/更新测试文件：`opt-snapshots-asr.test.mjs`（B1/B2/B3/B4/D5/E4 及反例）、`opt-editorial-modules.test.mjs`（C3/C1 存储/E1/E2/E3/F2 模块侧）、`opt-cache-policy.test.mjs`、`opt-s1s2-integration.test.mjs`（穿透/回收站/换模型换 tier 换提示词/乱序命中/读时迁移/C4/B2 编排集成）、`opt-review-fixes.test.mjs`（审查回归）、`audit-scripts.test.mjs`（度量/B0/ustar 纯函数合成测试）；`watch.test.mjs`、`watch-rules.test.mjs` 的 `runCalls` 契约同步为 watch 显式传 `explicitRunRerun:false, trigger:'watch'`。
- 根 `package.json`/`package-lock.json` 版本已从遗留的 `0.14.0` 先对齐 `0.14.6`（提交 `047a59e`）再升至 `0.14.7`，与 `plugin/package.json` 同步。未推送 main、未安装到生产 `desktop` profile（按清单在维护窗口一次性安装最终构建）。



### 复核根因（只读审计，不改生产数据）

- 固定 `local/model-calls.ndjson` 快照共 **1111 次真实请求**（2026-12-27 03:50:35–14:28:11 北京时间，10 小时 38 分窗口；文件仍在追加）：**成文写作（synthesis）633 次**，成功 212 次（33.5%），累计请求等待 116.01M ms（32.22 小时，并发相加）占全部等待 **89.4%**、token 14.03M 占 **52.6%**；**收录判断（assessment）478 次**，成功 438 次（91.6%），累计等待 13.78M ms（3.83 小时）占 10.6%、token 12.63M 占 47.4%。总等待 129.79M ms（36.05 小时），总 token 26.66M（输入 17.76M + 输出 3.81M + 缓存读 5.09M）。成文单阶段 421 次失败：307 次 `EDITORIAL_MODEL_TIMEOUT`（每次吃满 240 秒）、62 FAILED、50 ABORTED、2 EMPTY；失败占成文时间 72.0%、占成文 token 17.3%。
- **时间主因是重试，但 token 不是“全是重试”**：全部 461 次失败调用占累计等待 66.7%、token 10.2%（2.71M）。`attempt>1` 的重试尝试共 397 次（242+138+17），占累计等待 **49.4%**（64.17M ms）、直连 token **31.8%**（8.47M），也贡献了 149 次成功（占成功 22.9%）；其中 325 次失败重试发生在最终成功的同一 `bvid|stage` 组，占等待 46.1%、token 9.3%。**329 次超时**合计 76.32M ms（占全部等待 **58.8%**）、2.42M token（9.1%）。
- 宿主侧大 token 主要来自多步代理循环的缓存重读：事故会话 `session-a806ca40…` 7 小时 42 分、220 条 assistant 消息/219 次 `run_code`，`totalTokens=52,735,250`（其中 cacheRead 52,563,699、输出 171,332），平均每步约 24 万 token；它等待 `bili_notes.poll` 21 次累计 16.71M ms（4 小时 39 分）与 `bili_notes.run` 9 次 1.63M ms，两项占整场 66%。知库数据根 36 个会话合计 `totalTokens=375.93M`（cacheRead 372.84M）；整改后 15 个会话仍 134.92M/761 步（含本次开发主线）。所以 0.14.6 同时压缩重试、校验重写与代理步数。
- 审计快照、脚本与结果保存在仓库外 `tmp/`（不计入发布包）。

### 行为变更

- **超时不再同路由自动重发整篇**：`classifyModelFailure(EDITORIAL_MODEL_TIMEOUT)` 的 `retrySameRoute` 改为 `false`、`lowerEffort:false`；`askJson` 在超时后直接 `persistDraft` 并返回失败，`buildFailure` 对 `EDITORIAL_MODEL_TIMEOUT` 返回 `retryable:false`，`watch` 立即记死信（`dead:true`），不再按 1h/6h/24h 自动重跑。只有用户显式 `fallbackEnabled:true` 时才允许切换备用路由一次；备用也失败即停。需要再试由用户明确 `forceRetry:true`。网络/5xx、空回复、max-tokens 截断、排队 406 的同路由有限重试、指数退避、熔断、预算、租约与 §406 内容安全语义保留；`modelTimeoutRetries` 名称沿用，含义收窄为非超时瞬时失败的额外重试次数（文案已同步）。
- **字幕引文放宽为规范化连续子串**：`matchSubtitleQuote` 不再要求引文恰好等于若干整行字幕的拼接；对每行建立规范化字符→原文下标映射，在整份字幕规范化串中查找唯一命中（可在一行中部起止或跨相邻行），回映原文精确片段、覆盖的起止秒数，并保留紧邻命中末尾的原文标点（如句末「。」）。仍执行控制字符/纯净检查，仍拒绝找不到（`QUOTE_NOT_FOUND`）与多处歧义（`QUOTE_AMBIGUOUS`），不放宽来源、不猜测改写。修复了逐字符归一化误用全局正则 `lastIndex` 的问题。同时修复“仅中段也按原话逐字命中”的写作/旧两步 claims 两种入口。
- **校验重写默认 1 次**：`DEFAULT_EDITORIAL_RUNTIME.validationRetries` 由 2 改为 1；老存盘未显式写该字段时自动用新默认，已保存的显式值保留（当前生产 `settings.json` 的 `editorial.runtime` 未固化该字段，重启后生效为 1）。`modelTimeoutRetries` 默认仍为 2（只作用于非超时瞬时失败）。
- **精简回执**：`bili_notes.settings` 的 `update` 成功回执默认只含 `ok/persisted/changed/updatedAt`（`changed` 是本次 patch 的叶子路径），不再回显整份 `settings` + `editorial`（约 40–50KB/次）；新增布尔参数 `includeSettings:true` 才附带完整回显，供确需同次读取的调用方。`bili_notes.library` 的 `list_notes` 默认只回摘要（`id/title/bvid/template/templateId/templateVersion/createdAt/updatedAt/collectionIds/titleSource/demo`/导语前 200 字），不再带正文、`claims`、证据与 `templateData`（此前单次可达 50KB）；`get_note` 读全文，确需完整列表传 `payload:{includeBody:true}`。HTTP `set_settings`/面板/持久化本身不变。
- **批量调用指引**：工作区说明新增「省时省 token 的批量用法」，`bili_notes.poll` 描述改为优先在同一次 `run_code` 内用较大的 `maxDurationMs`（调用方超时允许内，如 30–60 分钟）一次推进整批，不要每 8 分钟结束一步后让宿主重读上下文；逐条 `run` 在同一程序里循环并只输出精简字段；超时/熔断/不可用不要立即换模型或 `forceRetry`。未做项：插件后台作业队列/异步进度（仍由 Agent 驱动轮询，后续单列）。

### 测试与验证

- 新增/更新测试：`selfheal-model.test.mjs` 新增“成文满预算超时不同路由重发并 `retryable:false`”“超时后只有显式备用切一次”“字幕引文可在一行中部与跨行命中并回映秒数/原文/标点”，更新失败分类断言；`agent-control-tools.test.mjs` 更新 `settings.update` 精简回执并新增 `includeSettings:true` 与 `list_notes` 摘要/`includeBody:true` 行为测试；`settings-persistence.test.mjs` 改从 `get` 读回持久化值；`model-profiles.test.mjs` 默认 `validationRetries` 1；`editorial.test.mjs` 四个“默认三次/四次”断言按新默认改为“初始+1 次重写”；`watch-concurrency.test.mjs` 软失败测试改用非超时错误码；`pipeline.test.mjs` 原引文全行断言不改（我们的回映保留标点后保持通过）。
- `node plugin/scripts/verify.mjs` 6/6 全绿：单元/契约 **815 pass / 0 fail / 0 skipped**；`client-smoke` PASS；`interaction-smoke` **130 pass / 0 fail**；真实 Chrome browser-smoke **141 pass / 0 fail / 0 page skip**（9 个静态 keyboard-only SKIP 不计通过）；`check-size`：`plugin/client.js` 1,558,371 B（预算 1,572,864 B 的 99.1%，余 14,493 B）。`npm run typecheck` 通过。本轮未改 `client.js`。
- 本机构建与安装记录见 [token-retry-0.14.6-install-2026-12-27.json](./docs/verification/token-retry-0.14.6-install-2026-12-27.json)；公开发行仍为 0.14.5，0.14.6 未推送远程、未创建 Release。

## [0.14.5] — 模型授权收口：Agent 只读、租约冻结、预算硬停与独立审计（2026-12-27，正式发布 GitHub Release v0.14.5；本机已安装，未发布到 npm）

### 事故根因

- 事后核查目标会话与账本确认：会话所选主模型本身未变，但知库工作区 Agent 通过 `bili_notes.settings.update` 自主改写了评估/成文/备用模型和思考等级，真实直连调用消耗了额度。原指引把“修复兼容错误/模型不可用”授权给 Agent，并把工具描述成可改全部设置；运行时又会在超时/截断时自动降思考等级、在主模型失败时按已存列表自动换备用，旧回执还把备用路由写成规划主模型，宿主账本也不统计插件直连调用。

### P0：收回 Agent 模型写权限，默认不降级、不静默换模型

- **用户专属字段**：新增 `plugin/src/model-policy.js`。`bili_notes.settings.update` 在任何保存/校验前检查 `assessment/synthesis` 的 `enabled`、`model`（含思考等级）与 `teamCollaboration`，以及整个 `editorial.runtime`（并发、重试、熔断、备用开关/列表、单条与批次调用预算）。命中即整包返回 `MODEL_POLICY_USER_ONLY`、`requiresUser:true`、保护字段列表，**不部分保存**；合法非模型设置（如提示词、阈值、tier、快照、阅读）仍可按白名单更新。脚本/其他 Agent 无法通过此工具获得模型写入能力。
- **默认关闭备用**：`DEFAULT_EDITORIAL_RUNTIME` 增 `fallbackEnabled:false`、`fallbackModels:[]`、`maxModelCallsPerRun:8`、`maxModelCallsPerBatch:200`。旧存盘即使留有非空 `fallbackModels`，没有严格布尔 `fallbackEnabled:true` 也不得进入候选；只有用户显式开启才按原列表尝试。`fallbackEnabled:'true'`、`1` 等不视为真。备用列表关闭时仍可休眠保存，不再等于自动授权。
- **删除静默降档**：`askJson` 瞬时失败只在同一授权路由、同一思考等级有限重试；不再调用 `lowerEffortRoute`，超时/截断/空回复失败重试不降低 `reasoningEffort`；显式不支持的等级直接非重试失败并保留草稿。熔断、同路由瞬时重试、引文修复、草稿落盘仍保留。
- **冻结每次运行/整轮 poll 的授权**：`createModelPolicyLease` 对规范化模型策略（阶段启用、实际路由含宿主当前选择、团队开关、备用策略、重试/并发/预算）取 SHA-256。`orchestrator.run` 每次得到独立租约；`watch.runCycle` 为一整轮 poll 生成一个共享租约并传给每个任务。入口与每个真实模型请求发送前都验证摘要，运行中改配置、改宿主选择或预算字段即返回 `AUTHORIZED_ROUTE_CHANGED`、`retryable:false`、不派发下一请求，poll 记为 `stoppedBy` 并停止后续派发。等待中的在飞请求不被强行断言未发送。
- **硬预算**：单条上限防跨阶段与重试超支；批次上限由共享租约跨越多个任务/并发 worker 合计。每次派发前预留计数，仅 `requestSent!==true` 归还；已发出的失败/内容安全/超时尝试也消耗预算。触线返回 `EDITORIAL_MODEL_CALL_BUDGET_EXCEEDED`、`requestSent:false`、`retryable:false` 及 `budget.scope/limit/used`，不会切备用或提高预算。
- **回执如实**：统一 `buildFailure` 明确 `ok:false`；顶层实际 `provider/model` 与 `synthesis.provider/model/reasoningEffort` 报告真实出口，另保留 `configuredProvider/configuredModel` 作规划对照。评估/跳过记录的提供方、模型、档位与指纹使用实际评估路由，不再把备用或规划值冒充实际值。`bili_notes.run` 在成功、跳过、预算/授权失败三类回执透传 `modelPolicy`、`modelAudit`、可用时的 `selfHeal`。
- **系统指引同步**：`WORKSPACE_GUIDANCE`、工具描述、超时/不可用回执一律说明阶段启用/模型/思考等级/团队/备用/预算仅用户设置页可改；删除“Agent 可修兼容错误自行换模型/降档”的授权，要求保留已发生事实、如实报错并等用户决定。

### P1：显式用户开关、独立审计与可回滚持久化

- **设置页**：备用模型面板新增原生 checkbox「允许主模型失败时自动切换备用模型」（`data-setting:"runtimeFallbackEnabled"`，中英文案同步），初始与读回均严格取 `fallbackEnabled===true`。保存列表时同一请求显式发送 `{fallbackEnabled,fallbackModels}`；只保存休眠列表不会生效，用户勾选再保存才武装，取消勾选保存即关闭，失败保留草稿与开关原值。
- **用户通道保留**：HTTP `set_settings → applySettingsPatch → saveSettings` 仍可由用户修改全部运行策略并冷激活读回；HTTP 标记审计 `actor:user-settings-ui`。旧盘无新字段自动归一为关闭/默认预算。
- **策略审计** `local/model-policy-audit.ndjson`：用户策略实际变化记 `model-policy-change`（变更前后摘要、脱敏策略、actor）；Agent 被拒记 `model-policy-denied`（字段、当前摘要、`persisted:false`）；运行中漂移记 `authorized-route-changed`（期望/实际摘要）。
- **调用审计** `local/model-calls.ndjson`：每次真正发出的编辑模型请求一条（含失败），带 `runId`、`policyDigest`、`bvid`、阶段、尝试序、实际与规划提供方/模型/等级、`fallback`、`routeSwitches`、`requestSent`、`ok`、结果码/HTTP 状态、耗时、清洗后的数值 `usage`。`sanitizeModelUsage` 只保留有限非负的数值 Token/cache/reasoning/cost 字段，未知字段不落盘。审计写失败不让模型调用抛错；无有效 `paths` 时直接跳过，绝不回退写进程工作目录。该记录是插件自身编辑模型调用的独立审计，不替代宿主账本，也不含语音/外部网络检索的计费。

### 验证与边界

- **最终源码门禁**：`node plugin/scripts/verify.mjs` exit 0。`node --test` **811 pass / 0 fail / 0 skipped**（新增 `tests/model-policy.test.mjs` 7 项及自愈/预算/租约/poll 集成 7 项、Agent 权限与工具回执扩展）；client-smoke PASS（i18n 1652）；interaction-smoke **130 pass / 0 fail**；check-size PASS：`plugin/client.js` **1,558,371 B / 预算 1,572,864 B**，余量 14,493 B（99.1%）；`tsc -p tsconfig.json` exit 0。
- **真实浏览器**：verify 的自动探测在本工具调用环境因未找到 PATH 中浏览器而如实 SKIP，不计通过；随后显式 `--browser` 指向本机 Chrome **157.0.8103.38** 重跑 **141 pass / 0 fail / 0 page skip**。首次真实渲染发现新 checkbox 被旧输入样式拉高仅 19px、不满足 24px 点击目标（1440×900 与 900×800 两例失败）；已改 24×24 固定不压缩后三档设置页运行卡片全部通过，最小对比度 4.70:1、无横向溢出。9 个 keyboard-only 静态页 SKIP 不计通过。
- **离线覆盖**：默认关闭与旧盘休眠列表、无自动降档、显式开启备用成功及实际路由、单条预算触线未发送、失败尝试扣预算、共享批次预算跨顺序运行耗尽、真实 watch `runCycle` 预算停整批与授权漂移停批、真实数值 usage 清洗落盘、Agent 阶段启用/模型/团队/备用/预算/并发/混合 patch 整包拒绝与原子性、真实用户 HTTP 保存/冷激活读回/用户关闭/双 actor 审计、工具成功/跳过/失败的审计透传。
- **边界**：未在真实生产任务上触发预算或热切换，小时级行为与所有第三方提供方错误文案未逐一实测；本轮部署没有发起真实模型调用来“测试额度”，也没有产生生产 `model-calls.ndjson`。审计覆盖知库编辑模型调用，不替代宿主 `dsh-usage`，也不包含语音 API 或联网检索等外部费用。

### 部署与生产处置

- **构建与安装**：`npm pack --ignore-scripts --json` 生成 `dsh-zhiku-0.14.5.tgz`，**894,446 B、68 文件、解包 3,677,778 B**，SHA-256 `5144b6ca911df30c1896673bae9a5ccea9cb9fba430b19fda2720b6e0abcda26`，同包与同名 `.sha256` 保存在 `~/.dsh/local-plugins/`，并作为正式资产上传到 GitHub Release。npm 归档元数据仅用于校验、不发布到 npm：shasum `212502c6757a56c0b8d1dbb843e983d97293dc3a`；integrity `sha512-rH1gcp1N4ZZtXt4qB3J9iUlrw7B+jtD6zVucTt3GlM1Wks8die2YTOpdXUGsNe+iFQoqF4DTW6R1OuynSA1WtA==`。最终构建经官方 `dsh plugin --profile desktop remove dsh-zhiku` 再从 `~/.dsh/local-plugins/dsh-zhiku-0.14.5.tgz` `add` 全新安装，两次 exit 均 0（同路径同版本直接 add 会被 pnpm 去重成旧内容，因此最终用 remove+add 确保刷新）；profile 依赖指向最终 0.14.5 tgz，已安装 `package.json` 为 **0.14.5**，关键文件（`client.js`、`README.md`、`index.js`、`package.json`、`src/model-policy.js`、清单/工具/编排/watch/持久化/HTTP/自愈/配置模块）与仓库源码 SHA-256/字节逐一一致。旧 `dsh-zhiku-0.14.4-settings-ui-placement-20261226.tgz` 仍在 `~/.dsh/local-plugins/` 可回滚。
- **生产设置备份**：改动前把数据根 `local/settings.json` 复制到 `~/.dsh/local-plugins/dsh-zhiku-0.14.5-pre-policy-20261226/settings.before.json`（7,505 B），源/备份 SHA-256 同为 `6b029d5baadc5acd1011d08f69f6c03155fbc8e282e516c89b3b83f3c99fd976`。备份含原设置全文，保留在本机不入库；回滚时还原此文件并重装旧包即可。
- **用户授权整改**：用已安装 0.14.5 的 `applySettingsPatch` + 原子写盘路径（审计 actor `user-authorized-remediation`）只提交 `editorial.runtime:{fallbackEnabled:false,fallbackModels:[]}`。改后 SHA-256 `e620a9b83e5d354ae44be92bdf8aff155b761c7647845e4416b354039990d013`；逐字段比较仅 `updatedAt`、移除原备用 `magpie/qwenwork/flash max`、新增 `fallbackEnabled:false`，其他 sections 完全不变。评估与成文均仍显式固定为原有授权主路由 **`magpie/deveco/DeepSeek-V4.1-Flash-1214` / `reasoningEffort:max`**；评估阈值 45、成文 tier `web`、并发 4、熔断阈值 6 原样保留，新代码规范化后单条预算 8、整批 200、重试 2。
- **审计落盘**：生产 `local/model-policy-audit.ndjson` 已有一条 `model-policy-change`，actor `user-authorized-remediation`，前后摘要 `42d84a3c2a8e… → b340dcf005e1…`，策略快照确认 `fallbackEnabled:false`、`fallbackModels:[]`、预算 8/200；不记录提示词。`model-calls.ndjson` 不存在，因整改未调用模型。
- **生效边界**：新包已落盘并装入 profile；本轮没有强制退出或重启正在承载当前会话的 DSH 进程，因此**不声称活动进程内存已重载**。磁盘备用已清空，旧进程即使继续运行也无备用候选可静默切换；要启用 Agent 只读/租约/审计代码，需完全退出并重新打开 DSH。
- **正式发布 GitHub Release（发布后核验）**：[知库 v0.14.5 · 模型授权收口：Agent 只读、不降级、预算硬停与独立审计](https://github.com/luxiaosen1995/dsh-zhiku/releases/tag/v0.14.5) 已公开为 **Latest**，`draft:false`、`prerelease:false`，`publishedAt:2026-12-26T19:24:00Z`（北京时间 2026-12-27 03:24）；不发布到 npm。附注标签 `v0.14.5` 指向正式发行文档提交 `55610fdeaed69d645c7fe586cc92b923d92c6897`。Release 仅含两资产：[dsh-zhiku-0.14.5.tgz](https://github.com/luxiaosen1995/dsh-zhiku/releases/download/v0.14.5/dsh-zhiku-0.14.5.tgz)（894,446 B，GitHub digest `sha256:5144b6ca911df30c1896673bae9a5ccea9cb9fba430b19fda2720b6e0abcda26`）与 [dsh-zhiku-0.14.5.tgz.sha256](https://github.com/luxiaosen1995/dsh-zhiku/releases/download/v0.14.5/dsh-zhiku-0.14.5.tgz.sha256)（87 B，digest `sha256:4aa2fdfda16a83cf26e11b23898830fc3146bdf2c3954e6e362ae9cad5dca6cc`）。草稿先上传并核验，用 `gh release download` 把两资产下载回本机临时目录，与本机构建逐字节和 SHA-256 一致后再发布，下载临时件已清理；本地归档、`.sha256` 与完整发行说明保存在仓库外 `release/`（被 `.gitignore` 忽略），不随代码库分发。
- **GitHub Actions 最终门禁**：正式提交 `55610fd` 的 main verify run [51996131949](https://github.com/luxiaosen1995/dsh-zhiku/actions/runs/51996131949) `completed / success`；附注标签 `v0.14.5` verify run [51996131953](https://github.com/luxiaosen1995/dsh-zhiku/actions/runs/51996131953) `completed / success`。工作流只在 Ubuntu 验证，不构建归档或修改 Release；发布后纯文档回填提交仅记录本次核验，不改变标签指向的包内文件或 Release 资产。

## [Unreleased] — 设置页并发与备用模型面板、笔记落位归属即时同步（2026-12-26 源码改动，未发版）

### 设置页新增「批处理并发与备用模型」

- 位置：知库「设置 → 笔记操作 → 判断与信源」内，新增一张可折叠卡片（与评估/成文模型卡同款 `<details>` 折叠与三列下拉样式，默认收起、展开时才读取模型目录）。
- 「默认并发数」：数字输入 1–8，点「保存」持久化到 `local/settings.json` 并即时更新内存 `settings.editorial.runtime.concurrency`；轮询每次 `runCycle` 实时读取该值（`poll` 未传 `concurrency` 参数时自动采用此默认并发），无需重启、不热重载插件。非法值本地拦截，服务端拒绝时保留草稿并显示原因。
- 「兜底备用模型」：支持添加、移除、编辑 0–4 条备用路由，每条用下拉选择提供方、模型、思考等级（思考等级可选「模型默认思考」，此时不传 `reasoningEffort`），由宿主公开模型目录填充选项。点「保存」把 `fallbackModels` 数组通过同一 `set_settings` → `applySettingsPatch` → `saveSettings` 链路持久化到 `local/settings.json`，用服务端返回的规范化 `runtime` 回写界面，失败时显示服务端具体校验原因。
- 链路一致性：`mergeEditorialConfig` 对 `runtime` 字段级合并，单独保存并发不会清空已配备用模型，单独保存备用模型也不会重置并发；保存配置不做持久化主模型替换。

### 笔记落位与归属显示修复

- 根因核查：实测生产数据根中 `.md/.json` 文件与 `collectionIds` 均已落在 `收藏夹/<fav>/notes/`，但 `store.saveNote` **保存笔记时不更新收藏夹 `entries[].noteIds`**（只在收藏夹同步/对账时刷新）。因此新生成几十篇笔记后，侧边栏各收藏夹显示计数仍停留在旧值（如 2、1），而「笔记库」显示全部（如 61/86），看起来像笔记全落进了笔记库。
- `store.saveNote` 在提交笔记与 `kb.json` 后，同步维护所有本地收藏夹 `collections/<id>.json` 的 `entries[].noteIds`（按 `entry.bvid === note.source.bvid` 且属于 `note.collectionIds` 建立链接；不再属于该笔记归属的条目移除引用），并同步 `mirrorCollectionIndex` 写回 `收藏夹/<dir>/index.json` 镜像。只在有实际变化时写对应收藏夹文件，同步函数无 await、天然原子。从此侧边栏各收藏夹笔记数和详情列表无需等待 reconcile 即实时准确。
- 阅读页面包屑：当不是从某个收藏夹列表点进笔记（如从「笔记库」全部笔记、最近笔记或搜索进入）时，回退取笔记自身的 `note.collectionIds[0]` 显示所属收藏夹名称（如「美食菜谱」），不再默认显示「笔记库」。
- 新增测试：保存时即时同步 `noteIds`/`counts.notes`/镜像及改归属增减链接；`applySettingsPatch` 链路持久化与同级字段互不覆盖；设置页卡片懒加载、非法拦截、保存/失败草稿保留、备用模型增删改及清空；运行中 `watch` 原地更新 `runtime.concurrency` 后下一轮立即生效；真实 Chrome 下 1440 / 900 / 390 三视口展开态审计（无横向溢出、对比度 ≥4.5:1、点击目标 ≥24×24）。

## [Unreleased] — 批处理并发提速与失败自愈（2026-12-26 源码改动，未发版）

针对收藏夹批量转笔记长跑（实测串行约 5.5 分钟/篇、轮询超时/内容安全 406/引文校验失败白耗预算）做的并发与自愈改造。离线单测与完整 verify 通过；尚未在真实数百篇收藏夹任务上做小时级长跑实测。

### 并发流水线（默认并发 3，无需多线程 worker_threads）

- **整篇大锁缩为短提交锁**：`orchestrator.js` 的 `runSerialized` 原来把整篇（抓取+模型+快照）串行化，外部多开线程/`Promise.all` 也无法提速。现在只锁共享文件提交段（`kb.json` / `saveNote` / `saveTranscript` / `recordAssessment` / 快照挂载更新 / `tasks.json` 老路径）；元数据/字幕/弹幕/评论抓取、评估与成文模型调用、快照采集下载全部在锁外并行。非编辑老路径仍走整篇串行锁。
- **轮询同夹并发池**：`watch.js` 在每个收藏夹内按 `concurrency`（默认取 `editorial.runtime.concurrency = 3`，可调 1–8）并发跑 `orchestrator.run`；外层收藏夹仍逐个处理，`plan.runnable` 派发顺序确定。所有 `folderState`/`knownBvids`/`failures`/计数器与 `watch-state.json` 写入只在主协调循环串行执行（协调器只消费完成队列，不并发改共享状态）。`limit` 与单夹 cap 按「在途预留」派发，成功数严格不超上限；失败释放额度后继续补派。并发 >1 时不做整队 2–5 秒阻塞 sleep，`concurrency:1` 保留原间隔。
- **去重与缓存**：同 BVID（同模板）并发 `run` 共享同一 in-flight Promise，跨夹重复 BV 不会重复成文；模型路由解析（20 秒 TTL）与已成功抓取的转写/弹幕/评论材料（15 分钟 TTL，只缓存 `ok:true` 结果、防 412/限流被缓存）短期复用，重试不再重抓字幕弹幕。
- **工具参数**：`bili_notes.poll` 新增 `concurrency`（1–8）与 `forceRetry`（布尔）；`bili_notes.run` 与 `bili_notes.poll` 均把调用方 `exec.signal` 贯通到模型流。

### 模型与成文自愈（分类重试、熔断、备用路由、引文修复、草稿落盘）

- **修复「3 次循环只在 JSON 校验失败时重试」漏洞**：原来 `askJson` 遇到超时/406/网络失败/空回复/max-tokens 截断第一次就 `return`。现在按错误分类处理（新模块 `plugin/src/editorial-selfheal.js`）：瞬时错误（超时、网络/5xx、空回复、截断、排队 406 `WaitingInLine`、429）退避重试（默认额外最多 2 次，`modelTimeoutRetries` 可调 0–4，指数退避可被取消），超时/截断/空回复重试时自动把思考等级降一档（如 `max→high`，仅本次运行内存路由，不改设置文件）。墙钟预算控制：阶段耗时超过 1.5 倍单次超时后不再发起新的瞬时重试，避免重试把单篇最坏时间放大数倍。
- **严格区分两类 HTTP 406**：排队 406（`WaitingInLine` / high demand）按退避与限流处理、计入熔断；内容安全 406（`content safety` / `Session blocked`）绝不向同一上游重发同一 prompt、不触发模型熔断，优先切换 `fallbackModels` 备用路由。401/403 等非超时客户端错误不重发原路由，有备用路由则切换。
- **模型熔断器 + `fallbackModels` 运行期备用模型链**：按 `阶段:provider/model` 维度统计（成文连续超时不会被同模型评估成功清零），默认连续 3 次上游故障熔断 180 秒；冷却结束后半开探测，失败立即重新熔断，成功清零恢复。配置了 `editorial.runtime.fallbackModels`（最多 4 项 `{provider, model, reasoningEffort?}`）时，主模型熔断/限流/内容安全拒答自动按序运行期切换备用路由继续产出，**不修改持久化主模型设置、不调用 `configEditor.edit`、不触发插件热重载**。成功结果的 `provider/model/profileFingerprint` 如实反映实际成文路由，并附 `selfHeal` 统计。保存 `fallbackModels` 时若宿主公开模型目录则预校验路由存在性与思考等级。
- **弹幕/评论引文确定性抢救**：`resolveEditorialEvidence` 本就返回行原文 `row.text`。现在模型给的弹幕/评论引文写歪时（与对应 id 原文重叠度 ≥ 0.4），直接回退为该 id 的真实原文 `row.text`；quote 对但 id 写错时按引文反查真实弹幕/评论 id；完全无关的坏社区旁证只在该 claim 至少还剩 1 条通过严格校验的证据时剔除。`external` 与无法救回的唯一证据绝不静默丢弃。修复成功记录 warning `EVIDENCE_QUOTE_REPAIRED`，产出的引文 100% 来自抓取原文，不放宽 `tier:web` 外部来源要求、不自动降档。
- **失败草稿落盘与抢救闭环**：模型最终失败或校验多次不过时，把草稿与校验错误写入 `local/drafts/<bvid>.json`（原子写），后续该 BV 成功生成笔记时自动清除旧草稿。
- **`model-runner.js` 透传结构化线索**：失败结果附带解析出的 `httpStatus`、`providerErrorCode`、`retryAfterMs`（含秒转毫秒），供分类器精确区分故障类型。

### 退避、死信与取消

- **死信出口**：硬失败（`retryable:false`，如合成/模板硬错误）一次即标 `dead:true`；软失败保留原退避表 `[1h, 6h, 24h]` 但连续第 4 次失败也进入死信（`nextRetryAt:null`、`dead:true`），不再无限循环吃轮询预算。死信条目在普通轮询中跳过并返回 `reason:'DEAD_LETTER'`（区别于 `RETRY_PENDING`），`forceRetry:true` 可立即绕过退避期与死信重跑，`dryRun:true` 下同样预览。
- **取消贯通**：`AbortSignal` 从工具层一路传到 `llm.stream` 与退避 sleep；`EDITORIAL_MODEL_ABORTED` 不写入 `failures`、不计入 `failed`、不扣 `limit`，轮询以 `stoppedBy:'ABORTED'` 收尾并保留已完成的笔记。时间预算契约保持「做完当前在跑项即停」，再次 `poll` 自动跳过已成功与已评估项续跑。

### 顺手修复的轮询状态竞态

- 原 `getStatus` / `listFolders` / `preview` 在未 `start()` 时执行 `state = readStateFile()`：轮询正在运行（`running===true`）时外部查一次状态就会把内存 `state` 换成磁盘旧快照，导致正在写入的 `folderState` 失联、进度丢失。现在改为 `if (!started && !running)` 才重读，运行期间只读状态查询绝不覆盖共享内存状态。

### `editorial.runtime` 默认参数

| 字段 | 默认 | 允许范围 | 含义 |
|---|---|---|---|
| `concurrency` | 3 | 1–8 整数 | 轮询同夹并发数（0 不在此列；`bili_notes.poll` 参数可单次覆盖） |
| `modelTimeoutRetries` | 2 | 0–4 整数 | 模型瞬时失败（超时/网络/截断/空回复等）额外重试次数 |
| `validationRetries` | 2 | 0–3 整数 | 输出 JSON/内容校验失败的额外重试次数 |
| `retryBackoffMs` | 3000 | 0–60000 整数 | 模型瞬时失败基础退避毫秒（指数递增，上限 30 秒） |
| `circuitBreakerThreshold` | 3 | 0–10 整数 | 连续上游失败熔断阈值；`0` 关闭熔断 |
| `circuitBreakerCooldownMs` | 180000 | 1000–600000 整数 | 熔断冷却毫秒 |
| `fallbackModels` | `[]` | 最多 4 项数组 | 运行期备用模型路由 `[{provider, model, reasoningEffort?}]`；默认为空时不自动换其它模型 |

### 边界说明

- 采用 Node 进程内异步并发而非 `worker_threads`（瓶颈是网络与模型流式 IO）；不支持多进程各自跑同一数据根（无跨进程锁，`kb.json` 等共享文件仍会冲突）。
- `teamCollaboration` 开关维持原状硬拒绝（`EDITORIAL_TEAM_UNAVAILABLE`），不与普通模型直连混淆。
- 若上游模型提供方本身限制并发/RPM，`concurrency` 调高仍可能触发更多限流；建议配合 `fallbackModels` 并先用 `concurrency:3` 跑长批次观察。

## [0.14.4] — 2026-12-26（判断与成文再校准、七套模板续写；本机构建，未推送、未发 Release）

本轮接着 0.14.3 的模板重做，解决两件事：判断把玩笑、口味吐槽和社区小抱怨当成事实错误，导致大量本可收录的教程被压低；成文仍偏摘要拼接，做法与教程缺少最后的收束，读者看不到来源原文和原链接。0.14.4 的源码扩展了上一轮 0.14.3 工作区，已经包含该轮工作区改动；GitHub main 与公开 Release 不被本次本机构建改写。完整实测与截图见[本轮验证记录](./docs/verification/prompt-template-evidence-first-0.14.4-2026-12-26.json)。

### 判断：从宽校准，但不和稀泥

- `plugin/src/editorial-prompts.js` 判断提示词重写：明确区分玩笑、反讽、夸张、个人口味和故意混淆事实；换碗频繁、步骤麻烦、餐具不对等弹幕与评论吐槽只反映观众偏好，权重低、通常不扣分；故意把关键事实说错、伪造数据或货不对板才重罚。评分从正向证据出发，不因没有外链、没附论文、没用高级术语、形式朴素就扣分；低分只给事实明显错误、空心或跑题。公开评论意见与事实断言分开，个人观点仍可得分。各维含义与 30/25/20/15/10 权重保持，`reasons` 按判断需要写足（保留上限改为 24 条）。
- 联网档判断要求模型先实际使用自带网络搜索，围绕关键数字、步骤、条件、版本等查多个方向，读过真实页面后才评分；不允许凭记忆、训练数据或猜测补出核查依据。无可用联网能力时不降档伪造证据。

### 成文：先取全，再整理，最后写成自己的正文

- 成文提示词重写为两步法：第一步从全部材料抽齐关键信息（主张、原句、数字、步骤、条件、例外），第二步把 claims 与已读原文整理为自洽正文；禁止照抄原句、只换近义词复述、把整段网页或评论堆进正文，也禁止把“网络资料”四个字当来源。多源一致写加强，互补写补全，冲突各留主张与出处，不折中编造。
- 联网规则要求先实际联网检索、点开原页面阅读，再把原文关键句与网页原始链接写进结构化 `external` 证据；每条主张至少一条对应证据，`quote` 必须逐字来自该页。网页标题/域名/原文/链接由证据自动呈现，正文不手写 URL、BV 号或时间码。插件仍是校验结构与措辞，不代模型抓网页、不把模型报告冒充逐页核验；未给合法外部证据仍报 `EDITORIAL_WEB_SOURCES_MISSING`。
- 主来源分层写入提示词、阅读页与导出：B 站原片的人工字幕/原声是讲解主来源，官方一手资料高于第三方长文，评论、弹幕和 AI 自动转写只作旁证；评论/弹幕再多也不升级为独立佐证。正文用完整、连贯的书面语讲清因果、做法和适用边界，篇幅由内容决定，不限字数、步数、条数。
- 技术安全边界与编辑质量分开：`orchestrator.js` 只保留标题 120、导语 12000、claims 500 条/单条 4000 字、外部引文 2–2000 字、模板正文上限 65536 等输入输出护栏；判断 `maxTokens` 2048→8192，低分理由不再只保前 3 条。`contracts.js` 导语上限同步为 12000；`tools.js` 的 `run` 说明与参数描述、claims schema 同步解除小上限。自定义模板显式 `max` 仍生效。
- 高风险数字校准（`orchestrator.js`）：**原片人工字幕直接说出的数字/步骤支持自身讲解，不再因没有第二个外部来源自动判待核**，仍保留原片 `resolved` 与时间码引用；仅社区评论/弹幕、仅模型检索报告或 AI 转写支撑时仍按原策略谨慎待核；原片人工字幕与网页/评论混合时主来源仍是原片。`EDITORIAL_POLICY_VERSION` 1→2，缓存指纹改变，旧口径的负面“未收录”不会挡住重新判断。

### 七套模板：总—分—总、先全部材料再动笔

- 新增 `plugin/src/template-prompts.js`，`templates.js` 统一导入，全部七套内置提示词用中文重写为证据优先的写作契约：先完整理解与抽取，再以读者能学会、能复述、能决策的方式重写；不再用旧的小字数、小条数、小步数约束模型，也不把社区玩笑/抱怨当来源冲突。`templates.js` 删除内置模板全部 `max` 限制，仅为确定性兜底保留必填字段（如 recipe/tutorial 的 `outcome`、`steps`）。
- **做法型（recipe）**：一句话要点 → 用料（全材料）与关键参数 → 步骤 → **收束总结 `summary`** → 注意事项 → 练习。**教程型（tutorial）**：一句话路线 → 开始前的准备（全材料/前置条件） → 原理 → 参数 → 步骤 → **收束总结 `summary`** → 避坑 → 练习 → 注意 → 疑问。其余拆解、评测、康奈尔、时间轴、复盘提示词全部加厚：拆解写因果与边界；评测优缺点支持 `{text, detail, claimId}` 对象并保留旧字符串；康奈尔摘要坚持自己的话；时间轴/复盘保留细节、条件、代价、可迁移边界。所有模板只对当前模板字段负责，不改写用户原文来源。
- 旧默认自动升级：`isLegacyReworkedBuiltin` 同时识别上一轮 0.14.3 的七套改写版指纹和更早的未改动默认；测试夹具固定在 `plugin/tests/fixtures/legacy-builtins-v3/`。匹配的未自定义副本自动升级到 0.14.4，旧 JSON 与提示词备份在 `templates/.history/`；用户改过内容的模板保持原样。新默认指纹：recipe version `sha256:1ebd291b…`、tutorial `sha256:3fd9c96c…`、opinion `sha256:6abffbac…`、review `sha256:f96d3152…`、cornell `sha256:e8a2408e…`、timeline `sha256:ab7346ee…`、experience `sha256:b9798a5d…`。

### 阅读、导出与窄屏：来源不抢正文，但随时可回查

- `plugin/src/note-export.js`：`sourceTraceOf` 按原片 > 官方 > 第三方 > 评论/弹幕排序并按主张汇总证据；步骤、列表、提醒、评分等对象项在正文后追加紧凑归属（如 `[1]（主来源：原片 0:42 https://…?t=42；另：鸡蛋全熟时间指南 https://…；另：评论 https://…#reply-9）`），表格和用料保持短角标不塞长 URL。HTML 导出把已转义的原链接渲染为 `target="_blank" rel="noopener noreferrer"` 的可点链接，保留原文引句与角色；外部模型报告仍诚实标注。
- `plugin/client.js` 的直读模板：recipe/tutorial 渲染新增 `summary` 块；ReadPaper 每个带证据的步骤/提醒在正文下显示一个胶囊「主来源：原片 00:42 ↗」直接跳原片对应秒数或原网页，旁边是默认收起的原生 `details`「＋ 来源卡 · N」。展开后逐项显示角色、标题、逐字引句、时间、证据 id 与原始 URL；原片人工字幕优先于官方、第三方长文、社区评论，AI/未知来源的网页标「模型检索报告，未逐页抓取」。卡片不默认展开，不打断正文；复核中修复了展开卡被挤在胶囊旁、原片链接点击高度不足、标签与用料说明对比度临界、以及手机档用料表四列横向溢出：展开后占满整行，原链接至少 24px 高，窄容器下用料改为分组卡片式折排。
- 顺手修正模板提醒的 `reason`：像「蛋的大小、起点水温都会影响时间」这样的人工待核说明现在原样显示，不再被 `reasonKey` 吞成泛泛的「待人工确认」；已知或全大写旧枚举码仍用本地化固定文案。双语 i18n 增至 1634 键。

### 回归与验证（Windows 本机）

- `npm run verify` 退出码 0，`verify: 6/6 全绿`，随后 `tsc -p tsconfig.json` 退出码 0。node --check PASS；单元/契约 **771 pass / 0 fail / 0 skipped**（上一轮 764 之外新增 4 条编辑流水线、2 条导出、客户端与浏览器回归同步扩充）；client-smoke PASS（i18n **1634**）；interaction-smoke **129 pass / 0 fail**；真实 Chrome **157.0.8103.38** browser-smoke **138 pass / 0 fail / 0 page skip**（91 页 / 138 例；9 个静态键盘项 SKIP 不计通过）。
- 新增 `reading-source-cards`（1440×900、1024×768、390×800）与 `reading-source-cards-dark`（1440×900）4 个真实浏览器用例：28 条探针覆盖三部步骤+提醒的来源胶囊、直接原片秒链接、外部原网页直链、默认收起、原位展开占行、来源顺序、逐字引文、模型报告标注、原链接安全属性与 24px 命中高度；审计 min font 12.5px、min contrast 4.70:1（暗色6.70:1），手机无横向溢出。截图存于 `docs/verification/reading-source-cards-0.14.4/`。
- `plugin/client.js` **1,544,853 B / 1,572,864 B**（1.473 / 1.5 MiB，余 28,011 B，已用 98.2%），SHA-256 `aadf44c962671e45657ded8df6facbe0e5069fa54dd3105fab57631e0b51d618`。源码版本 `0.14.4`，工作区根 `package.json` 仍是 0.14.0 的私有工作区标识，不代表发布版本。
- **本地构建与安装：** `npm pack --ignore-scripts` 生成 `dsh-zhiku-0.14.4.tgz`，**871,478 B、66 文件、解包 3,595,403 B**，SHA-256 `a1ed32bd40ef07d5f6c3864f1c4a3a5e6a5176a86399f28ee9fcd1ae6833d9f4`；解包 66 文件与仓库源码逐字节一致，无测试或凭据入包。已保存到 `~/.dsh/local-plugins/dsh-zhiku-0.14.4-evidence-first-20261226.tgz`，官方 CLI `remove`/`add` 均退出码 0，装入 desktop profile 后 66 个文件与包逐字节一致、版本读回 0.14.4；安装前 0.14.3 基线备份在 `~/.dsh/backups/zhiku-desktop-before-evidence-first-20261226`。**宿主会缓存已导入模块，需重启 DeepSeek Harness 才载入新代码；本次未重启，未验证运行中宿主已切换。**
- **边界：**验证用离线合成夹具、注入的假模型流与真实 Chrome 的静态合成页面；未调用真实计费模型，因此不声称某个模型已经稳定按新提示词产出更高质量；未实际联网检索外部网页，联网行为由提示词约束并由结构校验测试覆盖。未向 GitHub 推送、未打标签或 Release。

## [未发布版本] — 2026-12-25（已推送 main，尚未另发 Release）

> 本段记录 0.14.0 正式版之后、**已推送 main 但尚未另打版本标签或新 Release** 的修复；GitHub v0.14.0 Release 的正式归档仍不含这些改动。部分条目中的“未提交／本地提交／未发布”描述该轮当时的状态；最终状态以本段开头为准：代码与文档已推送 main，最终安装包仍是本机未发布构建、未上传 Release。本机历史安装见[首轮安装证据](./docs/verification/desktop-install-2026-12-25.json)，最终安装见[最终安装证据](./docs/verification/desktop-install-agent-aligned-2026-12-25.json)。已发布 0.14.0 的归档、校验和、标签与 CI 记录保持原文；其中“两步确认、授权有有效期”的描述已被本段取代。

### 冷启动收藏夹工作区回退修复 + 设置页持久化审计（2026-12-26，main 未发 Release）

**现象与根因：后端其实没丢规则，是前端对话助手绕过了规则**

- 用户反馈每次冷启动知库后宿主侧栏又出现全部收藏夹，必须进设置点「保存规则」才收起未勾选的文件夹。真实数据里的 `local/watch-rules.json`（schemaVersion 2，19 个收藏夹、5 个已勾选、14 个未勾选）与 `isWatchFolderSelected` 均正确；实时宿主诊断也显示后端 `refreshFolderWorkspaces` 启动时读到 5 个 allowed、注册表前后各 5 个。
- 真正来源是 `plugin/client.js` 的 `ChatCompanion.prepare`：Workbench 每次拿到 `boot.data` 都会调用它，它遍历 `chatTargetsFromBootstrap` 生成的来源与**全部**收藏夹，对宿主不存在的 path 直接调用 `workspaces.create({ path })`，完全不看轮询勾选；`ensureWorkspace` 在打开未勾选收藏夹对话时也会按需创建。点「保存规则」会调用后端 `set_watch_rules → refreshFolderWorkspaces`，按已持久化勾选删除未勾选行，所以表现为“点保存才生效”。
- 实时观察：宿主进程未重启时，`workspace.json` 的收藏夹行多次从 5 变 19，新增行 createdAt 集中在 18:50:21–25Z、18:51:17–21Z、18:55:24–28Z；这些时段没有新模块加载，后端诊断只允许 5 个，新增行逐个出现并在约 300ms 后被前端标题同步改名，符合前端 `prepare` 循环创建。

**修复**

- `plugin/client.js`：`prepare` 不再调用 `workspaces.create`，只对后端已注册的行同步显示标题；`ensureWorkspace` 只复用已存在的后端工作区，未勾选收藏夹没有工作区时打开对话返回 `NO_WORKSPACE`，不再按需重建。后端仍是收藏夹工作区镜像的唯一入口，按已保存勾选在启动、保存规则、账户切换等时机 reconcile；未勾选仅移除宿主注册行，不删文件夹、笔记或会话日志。
- 设置页审计（逐控件矩阵见[审计报告](./docs/verification/settings-persistence-audit-2026-12-26.md)）：唯一高置信真实缺口是阅读默认展开开关 `receiptDefaultOpen`/`chatDefaultOpen`。后端已把两者写入 `local/settings.json → sections.reading`，bootstrap 也返回，但前端开关和行为只读 `localStorage` 的 `ui.*`，从不消费后端值：同浏览器同缓存看似正常，新浏览器、清 localStorage、换设备或 Agent `settings` 工具改后端后会回退为默认 true。修复：`loadBoot` 成功后以 `bootstrap.settings` 顶层布尔值为准回填 `uiPatch → patchUi` 并更新本地缓存（兼容旧 nested `reading` 形状）。
- 其余账号写入授权、自动同步间隔、轮询规则/逐夹勾选、AI 成文/模型/提示词、转写与 ASR Key、画面与版本保留、快照各开关/画质/热评上限、闸门、工作区位置均有保存动作与冷启动读回，未见其他高置信缺口。`transcript.language`、`snapshot.retentionDays`、`videoMaxHeight`、`videoBitrateKbps`、`reading.defaultView` 可被后端存/读但设置页无对应控件，属信息项。未实测真实凭据落盘与强杀桌面冷启动，边界见审计报告与[本轮证据](./docs/verification/cold-start-workspace-persistence-2026-12-26.json)。

**回归与验证**

- 新增/更新：`host.test.mjs` 保存后释放实例、共享注册表与磁盘再次 `apply` 的冷启动回归；`client-smoke.mjs` 断言 `prepare` 零创建工作区、未勾选收藏夹打开对话被拒且不重建，并覆盖空/过期 localStorage 下服务端 false/true 回填；`interaction-smoke` 与 `browser-smoke` 夹具改为真实后端顶层 reading 语义并配对受影响场景。
- `npm run verify`：exit 0，6/6 全绿；unit 764 pass / 0 fail；client-smoke PASS（i18n 1630）；interaction-smoke 129 pass / 0 fail；Chrome 157 browser-smoke 134 pass / 0 fail / 0 page skip（9 个静态渲染 keyboard-only SKIP）；typecheck exit 0。
- 安装：本机未发布 `dsh-zhiku-0.14.3.tgz`（857,067 B，sha256 `ac736af4…ffb17`，66 文件）安装到 desktop profile，解包逐文件 `diff -rq` 无差异；最终安装后只读观察真实宿主收藏夹工作区稳定为 5 个。未推送 GitHub、未发 Release。
### 笔记归属落盘与工具运行稳定性修复（2026-12-26，main 未发 Release）

**笔记落错文件夹：根因与修复**

- 根因有三层：`composeNote`/orchestrator 生成的笔记从不写 `collectionIds`；`store.saveNote` 只按 `note.collectionIds` 选目录，于是全部落共享 `notes/`；`planReconcile` 对缺字段的旧笔记按“本地收藏夹条目里已有这个 bvid”推定归属，导致 `membershipChanges`/`noteUpdates` 为空，`applyReconcile` 又只保存收藏夹索引、从不写回笔记。三层叠加后，即使同步收藏夹、索引里 `noteIds` 正确，笔记也永远留在笔记库。
- `plugin/src/store.js`：`saveNote` 在 `collectionIds` 未提供时按未归档收藏夹的条目（bvid / noteIds）推导并写入归属；显式 `collectionIds: []` 仍是权威，留在共享 `notes/`；推导失败不阻塞保存。
- `plugin/src/reconcile.js`：缺 `collectionIds` 的旧笔记视为尚未落位（prior `[]`），首次 reconcile 即计划 `noteUpdates`；`applyReconcile` 逐条 `store.saveNote({...note, collectionIds}, {version:false})`，由 store 写新位置、提交 kb.json 后删除旧副本（无重复），失败进 `errors` 并留在 `pendingNoteUpdates`；之后 `bili_notes.library`/文件夹过滤按归属命中。多收藏夹按第一归属落一个目录，取消收藏或移出最后一个收藏夹会回到共享目录。
- 真实数据：迁移前已备份（`~/.dsh/backups/zhiku-before-placement-fix-20261225T190528Z`）；3 篇旧笔记经同一 reconcile 流程落位：生腌辣椒、菠萝炒牛肉粒 → `收藏夹/fav_1754825275/notes/`（美食菜谱），Cloudflare Pages 博客 → `收藏夹/fav_3670210175/notes/`（NAS与网络）；共享 `notes/` 只保留 3 份 transcript 与 `.versions`，kb.json 仍恰好 3 篇、每篇仅一份 JSON/MD，收藏夹 `entries[].noteIds` 与镜像 `index.json` 同步。

**设置保存后 `unknown tool "bili_notes.settings"`**

- 根因：`saveSettings` 用宿主 `configEditor.edit` 改配置行，触发 Cordis 热重载；旧实例的工具注册被 dispose，新实例注册前几秒的 `run_code` 绑定仍是旧表，所以成功 `settings.update` 后紧接的 `settings.get`/`update` 报 UNKNOWN_TOOL。
- `plugin/index.js`：`reading`/`snapshot`/`collections`/`transcript`/`versions`/`visual`/`editorial` 七个可编辑段保存为数据根 `local/settings.json`（schemaVersion 1、原子写、串行队列），成功即更新进程内 `settings` 并返回；激活时以本地文件为准覆盖宿主配置。不再调用 `configEditor.edit`，保存不重载插件、不丢进行中的轮询。URL 迁移等仍走宿主配置。

**长批次 `bili_notes.poll` 超时 / 中断**

- 根因：`limit` 只计成功/评估后不收的条数，3 条 `EDITORIAL_WEB_SOURCES_MISSING` 失败不耗上限，`poll {limit:1}` 实际跑了 1,065,740 ms；`run_code` 的 `timeoutMs:900000` 先触发 `tool call aborted`，宿主等工具体结束才返回，结果被丢弃。另一次 `limit:99` 的 poll 在宿主重启时被杀，running/lastCycle 没有收尾。
- `plugin/src/watch.js`：`runCycle` 新增 `maxDurationMs`（每条开始前检查截止时间，到点做完当前条即停，`stoppedBy:"TIME_BUDGET"`）并支持调用方 `AbortSignal`（当前条收尾后 `stoppedBy:"ABORTED"`，跳过等待间隔，释放 running 锁并写 lastCycle）；已完成条目逐条落盘，下一次 poll 跳过已成功/已评估条目继续剩余队列。
- `plugin/src/tools.js`：`bili_notes.poll` 默认 8 分钟预算，可传 `maxDurationMs`（1000–86400000），转发调用方 signal；工具/参数说明写清 `limit` 语义、失败耗时、应循环调用而非只调大 run_code 超时。

**验证**

- 新增 `note-membership.test.mjs`（4）、`settings-persistence.test.mjs`（1）、`poll-budget.test.mjs`（4）全部通过；更新 `reconcile.test.mjs`（7/7）与 `account.test.mjs` 的 syncFavorites 用例以匹配“缺字段旧笔记首次 reconcile 落位”的新契约。`cd plugin && node --test tests/*.test.mjs` → **764 pass / 0 fail**；`npm run typecheck` 通过。`node plugin/scripts/verify.mjs` 前 4 步通过，第 5 步 browser-smoke 有 1 个不在本次改动文件内的既有失败（`reading-default-off`，并发会话的阅读页改动，同一失败也见其 `tmp/verify-persistence.log`）。
- 迁移先在真实数据的临时副本上演练并由脚本逐项核验（归属、唯一副本、kb 计数、收藏夹 noteIds/镜像、再次计划稳定），再对真实数据执行；证据保存于 [note-placement-tool-fixes-2026-12-26.json](./docs/verification/note-placement-tool-fixes-2026-12-26.json)。
- 已打包安装到本机 desktop profile（先生成 `~/.dsh/local-plugins/dsh-zhiku-0.14.2-placement-20261226.tgz`，sha256 `9a36b567…`；随后并发会话用含同一份修复源码的 0.14.3 构建重装，当前依赖为 `dsh-zhiku-0.14.3-persistence-20261226.tgz`，安装目录的 5 个修复文件与仓库/placement tarball 哈希一致；对安装副本运行 9 项新回归全过）。DSH 宿主进程会缓存已导入的插件模块：运行中的后端在安装后仍执行旧 `saveSettings`（19:12:24Z 仍写宿主 `cordis.patch.yml`，未生成 `local/settings.json`），因此**需要重启 DeepSeek Harness** 才会载入新代码。
### 笔记模板重做：教程型 / 复盘型新增，四类内置写深，模型真实选模板（2026-12-26，main 未发 Release）

**根因（调研 + 代码对照）**

- 19 个收藏夹共 1,208 条视频，约六成是教程/做法类（菜谱 335、饮品 58、餐饮经营 91，软件/AI/编程/NAS/效率等 350+）。真实笔记 `note_my389xtx_q37dpb`（Cloudflare Pages 教程）生成成 `template:'tutorial'` 但 `templateId:'opinion'`：12 条 claims 中 11 条带「社区说法，待核实：」前缀、6 条待核，templateData 只有 `thesis/arguments(5 句)/counter/pending/questions`，字幕里约 15–25 个可执行步骤全部丢失。
- 旧提示词的硬上限把简略当成纪律：拆解型论证 3–5 条、时间轴 3–5 个时刻、评测优缺点各最多 3 条、康奈尔线索最多 6 条；按菜谱写的做法型没有位置放界面路径、命令、预期结果、失败信号；`tutorial` 在旧客户端被映射成菜谱。参考康奈尔笔记法、Zettelkasten、渐进式总结、费曼、SQ3R、Diátaxis 等公开方法后，把「教到能照做」「论证到能复述」「评测到能决策」「复盘到能迁移」定成字段。
- 旧客户端只认识 5 个硬编码模板。`review` 提示词写 `{pros,cons}`，客户端只读 `.left/.right`，优缺点整块消失；`opinion` 的 background/boundaries/questions、`timeline` 的 takeaways/links 也不渲染。旧 `seedDefaultTemplates` 只升级 `recipe`，内置模板改版不会下发；已安装数据里的五套模板与旧默认完全一致、用户未自定义。

**改动**

- 新增 `plugin/src/template-prompts.js`：`NOTE_BASICS`、`NOTE_DEPTH_RULES`（先读懂再写、理解优先原话其次、写深写全、忠于证据、正文纯净、不写空话）与 tutorial / opinion / review / cornell / timeline / experience 六套中文提示词。`recipe` 继续使用 `templates.js` 原 `WRITING_STEPS`，JSON、提示词、version `sha256:61888f3d8dd00846c126605e5f327beab3da625fff59ecbe2a934ce12729ecee`、promptDigest `sha256:133261e0f4a6a0d56122897778e5e72893f4d99a9262f54263967d65e4ec7406` 均未变。
- `plugin/src/templates.js`：内置模板从 5 个扩到 7 个。**tutorial**：`outcome`（必填，一句话路线）、`prerequisites`、`principles`、`params`、`steps`（必填，不设步数上限，每步 `title` + `text` 具体操作 + `detail` 预期结果/判断标准/易错提醒）、`pitfalls`、`practice`（动手自检）、`cautions`、`questions`；**experience**：`outcome`（必填）、`background`、`approach`、`decisions`、`results`、`pitfalls`、`lessons`、`cautions`、`questions`。**opinion** 新增 `background`/`boundaries`，arguments 去掉 3–5 条上限；**review** 新增 `alternatives`、放宽 setup/scores 上限；**cornell** 新增必填 `notes`（自己的话）、`cues`、`excerpts`、`terms`、`doubts`，summary 必须自己的话；**timeline** 新增 `takeaways`/`links`、去掉 3–5 个时刻上限。
- `plugin/src/templates.js` 升级：新增 `isLegacyReworkedBuiltin` 与 `LEGACY_REWORKED_BUILTINS` 旧指纹，仅当旧 `opinion`/`review`/`cornell`/`timeline` 的 version 与 promptDigest 同时匹配未改动旧默认时原地升级，旧 JSON 与提示词先备份到 `templates/.history/`；用户改过的模板保持原样；`tutorial`、`experience` 自动新建；`recipe` 仍走原 `isLegacyBuiltinRecipe`。
- `plugin/src/compose.js`：旧 enum 映射更新（tutorial→tutorial、knowledge→opinion 等），新增 `detectTemplateId` 关键词推荐（recipe→review→experience→opinion→tutorial），`recipe` 正则扩展常见食材/菜名；`plugin/src/orchestrator.js` 用它作推荐值。
- **模型真实选模板**：`plugin/src/editorial-prompts.js` 新增 `templateChoiceRule` 变量与 `templateChoice:'auto'`；未显式指定模板时，成文提示词附上全部内置模板的填写说明，模型自己选体裁并返回所选 `templateId` 与对应 `templateData`（标题关键词只是推荐值，可改选）；显式指定或候选是自定义模板时仍强制单一模板。`orchestrator.js` 在 `askJson` 重试循环里依据模型所选模板调用 `validateTemplateData`，字段错误、不存在的 claimId、缺必填项会带具体错误重试（最多 3 次），不再静默丢弃结构化数据；`selectTemplateForNote` 接受模型返回的任一所选有效模板。
- `plugin/client.js`：`TEMPLATE_IDS`/`TEMPLATE_CATALOG` 增 tutorial（绿）与 experience（琥珀），共 7 项；`templateIdOf` 修正 legacy `tutorial`→tutorial；`buildTemplateModel` 增加 `sections`（带 pre/post 位置的分组列表）与 `blocks`（背景段落），为六类模板写出分支，并保留旧笔记兼容（旧 `guidance`/`cues+excerpts` 康奈尔、旧 `{left,right}` 优缺点）。`ReadPaper` 复用既有 `.bn-rd-sec/.bn-rd-step` 等样式渲染分组、块、步骤的「提醒」行，未加 CSS、未提高字节预算。客户端文案双语同步；评测优点/缺点独立分组，不再混入分项表现；康奈尔 terms 渲染为术语+解释；时间轴 links 保留说明；拆解型疑问与边界、复盘型全部字段均可见。
- `plugin/src/note-export.js`：`renderList` 保留 `detail`（`item.detail ?? why ?? note ?? example`），两栏 `renderTwoCol` 支持对象项与旧格式；修复标题已有句末标点时重复加冒号。Markdown/HTML 导出同步保留准备/原理/步骤提醒/避坑/优点缺点/术语/复盘字段的明细。
- 模板页「套用到当前笔记」仍只对 `recipe` 生成确定性内容；其它模板需要模型撰写 thesis/outcome/summary 等，不允许用 claims 伪造，后端保持如实拒绝（既有契约未改）。

**验证**

- 单元/契约 **754 pass / 0 fail / 0 skipped**：新增模板 7 项与 recipe 指纹冻结、旧内置自动升级+`.history` 备份+自定义保留、路由（Cloudflare 教程→tutorial、科普→opinion、评测→review、经营→experience、菜谱→recipe、无匹配→null）、模型选教程模板保存并通过 `validateNote`、模型改选覆盖关键词推荐、错误 claimId 触发带错重试、6 模板真实阅读页渲染与顺序、非 recipe 模板导出保留 detail。
- client-smoke PASS（i18n 1,630）；interaction-smoke 129 pass / 0 fail；真实 Chrome 157.0.8103.38 browser-smoke 134 pass / 0 fail / 0 page skip（9 keyboard-only 静态项 SKIP）；`client.js` 1,535,749 B / 1,572,864 B（余量 37,115 B）。
- 用真实 Cloudflare 字幕按新教程提示词人工模拟产出的样例经 `validateTemplateData` 通过并渲染/导出为预览（明确标注是模拟样例，不是真实计费模型输出）；本机安装与真实数据升级证据见 `docs/verification/note-template-rework-2026-12-26.json`。

### 修复

- **账号写入授权改为单次确认、立即生效、不设过期。** 默认仍关闭；点开关只弹出一次确认面板，写明绑定当前登录账号（脱敏）、13 个动作的完整范围、部分成功/不可逆/结果未知风险及生命周期；确认前不调用任何开启接口、不写入。点「确认并开启」只调用一次 `enable_write_grant`，成功后立即 `active` 并 `writable`（登录匹配时），不再有 `begin_write_grant` / `confirm_write_grant` 两步与 5 分钟挑战过期。重复确认幂等返回既有授权。
- **授权生命周期与唯一权威。** `account-write-grants.json` schema v2 是唯一授权权威（`gates.json` 仅镜像）。授权在重启、自动同步和轮询后保持有效；仅在手动关闭（`user_revoked`）、退出登录（`logout_revoked`，包括 `clear_bili_cookie` 成功）或真实换号（`account_switch`，新 mid 认证成功）时立即撤销并持久化。已撤销授权不会因重新登录同一账号而自动恢复，需要重新开启并确认一次。短暂无法确认登录（网络超时、412/429、探针不可用）不撤销，只让 `writable=false` 并给出原因。
- **v1 迁移与损坏恢复保守处理。** 旧版只完成第一步的 `pending` 一律作废并记录原因；只有 `gates.json: accountWrites=true` 而没有完整授权记录时关闭并说明授权不完整；旧授权与总闸不一致时按撤销处理；完整的旧授权且总闸为开则保留并迁移为 v2。损坏的授权或总闸文件按未开启处理，原文件先备份为 `.corrupt-*.bak` 后再写新状态。开启时写盘失败回滚内存并报 `persist_failed`；撤销时写盘失败仍立即在内存生效、不宣称已持久化，后续状态读取会重试写盘并可恢复。
- **登录状态检查与刷新闭环。** 检查登录状态按认证探针结果区分 `authenticated` / `unauthenticated` / `expired` / 暂时未知，未知时保留上一次已证实的登录态和授权，不再把网络失败误报成退出登录。Cookie 导入成功后关闭登录面板、刷新账号区与侧栏身份；退出登录清除后同样关闭登录面板并立即撤销授权。保存自动同步后使用真实响应刷新自动状态，刷新失败不再把“已保存”误报成保存失败。
- **设置页布局与轮询刷新。** 账号写入区提升到账号工具区（同步/自动同步）与自动轮询之前；12 张动作卡与关系分组卡默认折叠、点标题展开，展开状态 `aria-expanded` / `aria-controls` / `hidden` 同步。轮询设置新增显式刷新入口与加载/刷新/空/失败状态，失败保留旧列表；监听账号数据变更事件进行软刷新，保留未保存的轮询草稿。
- **授权事件同页刷新补全（真实验收发现）。** 真实 `account_status` 同时带 `gate` 与 `gates` 两份彼此独立的总闸快照；此前 `bili-notes:gates-changed` 只更新 `gate`，导致手动撤销后同页的写入按钮和「账号写入授权尚未开启」提示要整页重载才恢复（后端当时已拒绝写入）。现在同时更新两份快照：撤销后 14 个写入提交按钮立即禁用并恢复「去开启」提示，显式重新开启后提示立即消失。interaction-smoke 的假宿主改为返回两份独立副本，已能覆盖此回归。
- **补充文案与入口。** 未登录账号区保留「检查登录状态」，登出后仍可主动确认未登录；「画面与版本」摘要改为「证据帧显示 开 · 640 px · 旧稿保留 10 份」，只修正对既有证据帧/旧稿功能的描述，未删除或隐藏该区。
- **文案与工具说明。** 同步更新中英文 i18n、设置页文案、`bili_notes.run` 帮助说明与双 README、本 CHANGELOG；移除“两次独立确认/授权会过期”的现行描述。历史 0.14.0 Release 说明保留原貌并注明已被本段取代。

### 验证（Windows 本机，当前工作区）

- `npm run verify` 退出码 0，`verify: 6/6 全绿`，随后 `tsc -p tsconfig.json` 通过：单元/契约 **720 pass / 0 fail / 0 skipped**（含新增 `plugin/tests/account-write-lifecycle.test.mjs` 8 项）；client-smoke PASS，i18n **1,527** 项；interaction-smoke **128 pass / 0 fail**；真实 Chrome **157.0.8103.38** browser-smoke **111 pass / 0 fail / 0 page skip**（76 页 / 111 例，另有 9 个 keyboard-only 静态项 SKIP，不计通过）。
- `plugin/client.js` **1,453,105 B**（1.386 MiB）/ 预算 **1,572,864 B**（1.5 MiB），余量 **119,759 B**（已用 92.4%），SHA-256 `b70476bea4d54fc359a362ae76939dfbb7fd0653ab16be1e00a0e8338e760906`。未提交、未发布；验证阶段在 `.gitignore` 的 `tmp` 内打过验证用 tgz 并安装到隔离 `DSH_HOME`。随后按用户要求，用当前工作区构建的本地安装包（`~/.dsh/local-plugins/dsh-zhiku-0.14.0-account-lifecycle-20261225.tgz`，784,463 B，SHA-256 `985a108889e25a6098a843f89eaa1c9db71f576b42bc2c2f0b1791b3de3e95b0`）安装到本机 desktop profile，备份在 `~/.dsh/backups/zhiku-desktop-before-account-lifecycle-20261225`；正式归档与校验和未变。详见[本机安装证据](./docs/verification/desktop-install-2026-12-25.json)。
- 真实宿主/浏览器端到端验收与证据见 [docs/verification/account-write-lifecycle-2026-12-25.json](./docs/verification/account-write-lifecycle-2026-12-25.json)。未向真实 B站账号发送写请求。

### 追加：多账号切换 / 退出 / 清除、轮询全选与设置页易用性（2026-12-25 同批本地提交）

- **多账号下拉切换与凭据隔离。** 新增 `plugin/src/account-sessions.js`：已保存账号的脱敏元数据存于插件状态目录 `account-profiles.json`（schema v1，原子写，损坏时备份 `.corrupt-*.bak`，绝不存 Cookie）；Cookie 仍只存宿主凭据服务，当前生效沿用 `BILI_NOTES_BILI_COOKIE`，各账号另有分键 `BILI_NOTES_BILI_COOKIE_<mid>`。设置页「账号登录与操作」新增「当前 B 站账号」下拉直接切换已登录账号（选项带昵称、脱敏 mid 与「当前使用 / 已退出」后缀），扫码/导入 Cookie 登录按钮改名「登录新账号」并与下拉职责分开；即使登录面板展开下拉也常驻上方可改选。选中已退出账号在登录面板顶部显示重登目标横幅，不假切换。新增 `list_accounts`、`switch_account`、`logout_account`、`remove_account` 四个 HTTP action（`HTTP_ACTIONS` 63→67），`bootstrap` 与 `account_status` 内嵌脱敏 `accounts`、`activeAccountMid`、`multiAccountAvailable`。
- **退出与清除边界清晰且不删本地数据。** 「退出账号」二次确认具名当前账号，清除当前 Cookie、以 `logout` 立即撤销写授权，保留脱敏记录供重登；「清除账号」确认面板带目标下拉（默认预选非当前账号、标注「当前使用/已退出」，手动选回当前账号时显示额外红色警示，聚焦取消按钮、支持 Esc 并归还焦点给触发按钮），移除所选账号凭据和列表项，清除当前账号时同时退出并撤授权；这两个动作本身都不自动删除本地笔记、收藏夹索引或磁盘文件夹；清除后可通过新增的本地清理入口显式勾选移除。切换/退出/清除互斥清理确认状态，打开或取消登录不再复活旧确认框。
- **切换后左侧文件夹与宿主工作区跟随。** `bootstrap` 顶层 `collections` 与 `sources[].collections` 均按当前账号过滤；切号前将无主遗留收藏夹认领给原账号，切换时同步宿主 `收藏夹/` 直属工作区（注销旧账号目录的工作区行但保留磁盘目录，注册新账号目录并把原会话通过 `attachSession` 挂回）。根组件在真实账号 mid 变化时才重置不属于新账号的 `libraryCollectionId` 筛选（普通刷新即使集合短暂为空也保留用户选中项），并通过 `ACCOUNT_EVENT` 重拉 `bootstrap`；`AccountWriteSettings` 按账号 key 重挂载清写表单草稿，`WatchSettings` 在账号变更时清未保存草稿/预览/运行回执，普通 `data-changed` 软刷新仍保留勾选草稿。
- **全量同步与轮询不误伤其他账号。** `syncFavoritesLocked` 给本地收藏夹写 `local.ownerMid`，`reconcile` 的归档与索引过滤按同步快照账号过滤（B 账号同步不会把 A 账号收藏夹误标 `archived`）；`watch` 增加 `collectionFilter`（只作用于自动轮询与非显式选夹），`set_bili_cookie` / `login_qr_poll` 成功后保存分键 Cookie 并维护活跃账号。
- **轮询全选/全不选与吸顶跳转。** 轮询表上方新增原生半选主复选框（`data-watch-select-all`、真 DOM `indeterminate`）、「全选/全不选」「已选 N / M」计数、「定时范围」标签和琥珀色脏标记，右侧内聚「刷新列表」；当时只改勾选草稿，沿用「保存规则」落盘与刷新手动预览契约（本轮后续已改为勾选即时自动保存，见下节）。「立即运行」预览区明确标注「手动立即运行预览 · 不受上方勾选限制」，`watchManualBypass` 与页首导语改为与 `canRun` 契约一致的说明（不再宣称 dirty 时可随时运行）。顶部吸顶条提供 8 个分组 chip（首 chip 文案与目标标题统一为「账号登录与操作」）与当前项 `data-active`/`aria-current` 高亮、滚动侦测高亮、点击自动展开父/子组、焦点移交与按实测吸顶条高度动态设置 `scrollMarginTop` 的平滑跳转；吸顶条下沿加实色遮片避免滚动内容从 margin 缝隙漏出。
- **oil-ui 独立评审与 UX 独立评审闭环（一轮存量润色评审，不打分）。** 两位无制作历史评审者分别按 oil-ui【存量已有界面润色评审】标准与交互易用性审查报告修复：切换器去内层套盒、圆角收敛 8/12px、390px chip 横滑右渐隐、切号成功提示 5 秒自动消退（错误常驻）；AI 模型配置折叠条加「判断 · 」「成文 · 」前缀并在展开顶部显示「当前配置对象」上下文行、徽标左移紧邻标题、拉开保存行下间距；授权卡英文动作码与授权编号收进默认闭合的「技术明细」（完整编号可选中复制），family 分组卡内层去嵌套盒子并在折叠态显示含「取消关注 / 移出稍后再看 / 批量写入」的副标题；移除轮询与知库文件夹内层重复标题（外层 section 已有标题/导语）；全局 toast 移至右下避免居中压住「团队协作」等表单行。所有改动均经测试锁定契约核对（保留 `canRun`、逐字上限 clamp、12+1 写卡默认折叠、`data-*` 契约属性与锁定文案子串）。

#### 本轮合并工作区最终验证与安装（Windows 本机，2026-12-25）

- **清除账号后可选定移除该账号的本地笔记与收藏夹文件夹（新增后端与按钮）。** 账号区下方常驻轻量入口「清理本地文件」，`remove_account` 成功后会自动展开「移除账号本地文件」面板并预选刚清除的账号 mid（默认 0 勾选，绝不清账号即删文件）；已不在保存列表里的账号只要磁盘/索引仍有 `local.ownerMid` 资产也会作为归属账号列出（仅显示脱敏 mid，不伪造昵称）。新模块 `plugin/src/account-local-cleanup.js` 只接收 ID 入参、强制 `confirm: true`、逐次复核 `ownerMid` 并校验目录边界/软链接/共享目录冲突：勾选笔记走 `noteLifecycle.trashNote` 移入知库回收站（可在回收站恢复，保留防同步复活墓碑）；勾选文件夹先把其中笔记移入回收站，若仍有未移走的笔记 `.json` 则拒绝强删整个文件夹目录，否则删除目录与 `collections/<id>.json` 索引并由 `index.js` 注销对应宿主工作区行、清理会话缓存和刷新当前账号工作区。新增 HTTP action `list_account_local_assets`、`remove_account_local_assets`（`HTTP_ACTIONS` 67→69），不需要也不触发 B 站线上写授权，全程不读写 Cookie。顺带修复 `store.collectionForNote` 丢弃 `local` 导致笔记未按 `local.dirName` 写入收藏夹工作区目录的根因（无 `dirName` 遗留行保持原标题目录）。本地清理属于本地可恢复/可控文件操作：笔记随时可在回收站找回；删除文件夹目录本身不可逆，但 B 站线上收藏夹不受影响，重登同步可重新拉取列表（已进回收站笔记不自动复活）。
- `npm run verify` 退出码 **0**（`verify: 6/6 全绿` 后自动执行 `tsc -p tsconfig.json`，退出码 **0**）：`node --check plugin/client.js` PASS；`node --test` **733 pass / 0 fail / 0 skipped**；client-smoke PASS（i18n **1,586** 项）；interaction-smoke **128 pass / 0 fail**；真实 Chrome `157.0.8103.38` browser-smoke **134 pass / 0 fail / 0 page skip**（89 页 / 134 例，另有 9 个 keyboard-only 静态项 SKIP 不计通过）；`check-size` PASS，`plugin/client.js` **1,508,831 B**（1.439 MiB）/ 预算 **1,572,864 B**，余量 **64,033 B**，SHA-256 `b5e9e2684380218b9e161f7dfd9b117523d55875b1650edf328878ea28524479`。全程未向真实 B 站账号发送登录或写入测试请求。本机已用官方 CLI（remove/add 均退出码 0）重新安装本地包 `dsh-zhiku-0.14.0-account-local-cleanup-20261225.tgz`（812,163 B，SHA-256 `bb55a260e81d41f2bec824cf92494ae7cc379eead7fd3fbb2daa1b2dcfba3061`，64 个文件），备份在 `~/.dsh/backups/zhiku-desktop-before-local-cleanup-20261225`，安装目录 64 文件与解包包 **0 差异、0 多余** 且 `client.js` 哈希一致（`b5e9e268…`），并在安装副本上跑真实 Chrome 本地清理用例 **8 pass / 0 fail** 与后端真实磁盘清理冒烟通过（EXIT 0）；正式归档未动、桌面宿主未强杀重启。核验细节见[本轮本地清理安装证据](./docs/verification/desktop-install-account-local-cleanup-2026-12-25.json)。


### 追加：收藏夹勾选即时保存、双侧栏同步与 Agent 后端查询（2026-12-25 同批本地提交）

- **根因与修复。** 旧 `WatchSettings` 的勾选只改本地 `draft`，只有点「保存规则」才发 `set_watch_rules`；切换标签、收起/重开或重启即回到服务端状态（未保存时是默认全选），后端的 `bili_notes.status` / `rule get` / `folders` 也没有已保存的已选/未选名单。Agent 被问「勾选了哪些收藏夹」时只能拿默认全选，甚至转用自动电脑操作截图猜。现在单夹、全选、全不选都立即保存，失败回滚到后端已确认状态。
- **前端与接口。** `WatchSettings` 勾选后串行 POST `set_watch_rules {patch:{folders:map}}`，成功回执并按 `workspaceSync` 区分已同步/宿主不支持/失败；数值字段（间隔、单轮篇数）仍需显式保存。`get_watch_rules`、`set_watch_rules`、`bili_notes.status`、`bili_notes.folders`、`bili_notes.rule` get/set 都暴露 `selection`：`saved`、`complete`、`revision`、`selected` / `unselected`（`id`、`sourceId`、`title`）、计数与 `folders[].selected`。`watchSelectionSummary` 与宿主工作区过滤共用 `isWatchFolderSelected`（缺失默认选中，只有显式 `autoNote:false` 退出），读取失败时 `complete:false`，前端 fail-open 不把空行当全不选。
- **双侧栏即时同步。** `refreshFolderWorkspaces` 在账号过滤后再按保存的勾选过滤：未勾选的收藏夹只注销宿主工作区注册，保留 `收藏夹/` 目录、收藏夹索引、笔记和日志；重新勾选时恢复注册，并把进程内 `workspaceSessionCache` 记住的会话通过 `attachSession` 挂回（服务重启后旧会话不能凭空恢复，只能新建工作区，此点与账号切换相同）。插件左侧导航只过滤展示，全局收藏夹数据仍完整供设置页重新勾选；保存成功派发 `bili-notes:watch-selection-changed`，面板与侧边栏重新读取后端，切标签回来保持勾选。`set_watch_rules` 等宿主刷新失败会如实提示，不谎称已同步。
- **Agent 提示词。** `WORKSPACE_GUIDANCE` 与三个工具说明新增「状态查询硬规则」：问勾选/轮询/写闸先调 `bili_notes.status`、`bili_notes.rule({action:"get"})`、`bili_notes.folders({})`，以返回的 `watch.selection`/`selection` 为准并点名列已选/未选；明确禁止自动电脑操作、桌面自动化、截图、DOM、模拟点击代替后端读取。`poll` 或 `rule preview manual:true` 的 `folders[].selected` 只表示本轮手动计划范围，不能判断用户勾选；查询勾选时不要调用 poll 或 rule set，后端不可用则如实报告原因。
- **测试与文档。** 新增 `watch-selection.test.mjs`（默认选中/显式退出、摘要名单与空集、提示词契约）；host 集成覆盖 HTTP 保存、Agent 工具读取与 `rule set` 写规则后的宿主工作区注销/恢复、数据与会话挂回；interaction 新增勾选即保存、插件侧边栏实时隐藏与切页保持；client-smoke 增加快照完整性 fail-open 断言；browser-smoke 轮询用例改为验证自动保存回执且无未保存脏标记。`node --test` **738 pass / 0 fail / 0 skipped**，client-smoke PASS（i18n **1,591**），interaction-smoke **129 pass / 0 fail**，真实 Chrome **157.0.8103.38** **134 pass / 0 fail / 0 page skip**（9 个 keyboard-only SKIP），`tsc -p tsconfig.json` 退出码 0；`client.js` **1,521,137 B / 1,572,864 B**，余量 51,727 B，SHA-256 `e085987b7642d53d17d76fc22f9ce306d83a47f5c37f4cae5a216361e9242167`。本机安装证据见[轮询勾选安装证据](./docs/verification/desktop-install-watch-selection-2026-12-25.json)。

### 追加：全功能 Agent 工具化、真正跟随宿主、工具全量对齐与禁止 CUA 操作设置页（2026-12-25 同批本地提交，最终）

- **问题会话根因（不是勾选回归）。** 一次本地问题会话（会话标识不公开） 第 7 轮里，Agent 已用 `bili_notes.status` / `rule get` / `folders` 读到后端 5 个已选收藏夹；手动 `poll(folderIds,limit:1)` 失败根因是宿主当前 `magpie / qwenwork/kimi-k3.2-flash` 只支持 `high/xhigh/max`，而设置没有显式写作模型、成文阶段被强制发送默认 `low`，引发 `EDITORIAL_MODEL_UNAVAILABLE`（routeErrorCode `EDITORIAL_EFFORT_UNSUPPORTED`）。当时插件没有可读写设置的 Agent 工具，旧提示词只禁止用 CUA 查状态，Agent 才转去 CUA 点设置页；同一会话更早一轮还因没有账号写入工具而读 `.credentials.yaml` 拼临时 Cookie、直连 B 站写接口，并用 CUA 开关授权。
- **“跟随宿主模型”为何仍不兼容，以及真正修复。** 旧实现只跟随宿主 `provider/model`，判断阶段继承宿主思考等级，但成文 UI 选择跟随宿主时仍保存 `reasoningEffort:"low"`，服务端也会在配置缺失/旧归一化时默认 `low` 并把它作为显式 `reasoningEffort` 传给 `llm.stream`；宿主自己的对话使用宿主当前选择（例如 `high`），并不发送这个 `low`。模型目录明确声明不支持 `low` 时就报等级不支持。初次追加仅在不支持时省略 `low` 并返回 `fallbackFrom`，那只是绕过异常，并没有让成文跟随宿主真实等级；本轮改为：`provider/model=null` 时判断与成文两阶段都继承宿主 `currentSelection().reasoningEffort`，跟随宿主时忽略保存的 `reasoningEffort`（旧 `low` 不再发送）；宿主选择未带等级时不传该字段，按模型默认；`editorialRuntimeInfo` 与 `result.editorial.profiles` 记录 `effortSource:"host"`、`inheritedFromHost:true`。只有自定义模型的显式 `reasoningEffort` 才向宿主目录核实，不支持仍报 `EDITORIAL_EFFORT_UNSUPPORTED`/`INVALID_EDITORIAL_MODEL_PROFILE`，不静默降级。默认规范化成文等级由 `low` 改为 `null`；旧 `fallbackFrom`/`fallbackCode`/`fallbackNote` 逻辑与字段已删除。设置 UI 对两阶段跟随宿主都保存 `null`、下拉显示跟随宿主并展示“跟随宿主当前等级（{effort}）”，帮助文案同步，删除失效 i18n 键。
- **`bili_notes.settings`（新工具）。** 把 HTTP `set_settings` 的白名单与范围校验提取到共享 `plugin/src/settings-patch.js`，HTTP 与工具用同一实现，避免两套校验漂移。`action:"get"` 返回当前插件设置、`editorial.settings`（规范化配置）、宿主模型目录 `editorial.catalog.providers[].models[]`（含真实支持的 `reasoning.efforts`、`defaultEffort`）、`editorial.capabilities.stages`（当前可用性/实际模型与等级/`effortSource`/失败原因）及生效提示词；`action:"update"` 带 `patch`，支持 reading/snapshot/collections/transcript/versions/visual/editorial 与顶层展开默认项，校验模型/等级组合后持久化；保存后重算能力，失败不写。index 向工具注入 `saveSettings`、`autoSync` 与服务门面 `editorialCtx`。
- **`bili_notes.account`（新工具）。** `status` 返回账号状态、写闸/授权与可用动作；`accounts` 读取已保存账号列表（不含 Cookie，走同一 HTTP `list_accounts`）；`switch`/`logout`/`remove` 经同一 HTTP handler 变更已保存账号会话，`switch`/`remove` 需正整数 `mid`，三者都必须用户明确要求且顶层 `confirm:true`，未确认在工具层直接 `CONFIRM_REQUIRED`、不触达后端，后端仍按原逻辑撤销授权/更新自动同步；`write` 只调用 `account.writeAction({action,object|objects,idempotencyKey?})`，覆盖 13 类动作及 `fav-move`，仍受已有授权、写闸、串行队列、2–5 秒抖动、凭据-free 校验、意图/完成日志、写后读回与熔断保护；`journal`、`reconcile`、`rollback`、`relation_groups` 暴露审计/只读核对/有边界回滚/关注分组读取。未授权时原样返回 `TOTAL_GATE_OFF` 等拒绝，不暴露 enable/begin/confirm/revoke grant、gate、Cookie、二维码登录或语音 API key 工具；完成后也不能代用户撤销授权。
- **`bili_notes.library`（新工具，白名单 36 动作）。** `createApiHandler` 暴露与 HTTP 同一个 `dispatchAction`，`registerHttpRoute({onApiHandler})` 在 `apply` 里交给工具闭包；`library` 白名单覆盖：`bootstrap`/`refresh`（同一首屏只读聚合）、笔记/评估读取、get/export/update/trash/restore/purge、历史版本、重新套用模板、快照刷新/清理、`video_ticket`、`evidence_frame`、bundle 导出导入、收藏夹同步/重复检查/对账、`organize_favorites`、`list/get_collection`、`account_status`/`groups`/`local_assets`、`remove_account_local_assets`、语音状态/准备/取消/移除模型、`update_workspace_location`。工具层对 `import_bundle`、`remove_account_local_assets`、`update_workspace_location` 强制顶层 `confirm:true` 并注入 `payload.confirm`；`organize_favorites` 的 `dryRun:true` 仅只读预览，`dryRun:false` 应用必须顶层 `confirm:true` 并带预览返回的 `planId`，仍由后端重新读取账号、校验计划并逐项走授权/写闸/日志/回滚。`evidence_frame` 把后端返回的 base64 JPEG 写入数据根 `local/agent-evidence-frames/`，工具只返回 `framePath` 与 `read_image` 提示，避免把兆级 base64 灌进模型上下文；`update_workspace_location` 复用原 `relocateWorkspace` 返回 `reloading:true`，仅用户明确要求时调用。白名单仍拒绝 set_gate、enable/begin/confirm/revoke grant、Cookie、登录二维码、语音 API key、set_settings、write_action、轮询 set/run（各由专用工具或仅本人安全边界处理）。
- **提示词硬规则。** `WORKSPACE_GUIDANCE` 与 `settings/account/library/run/rule/status/favorites` 等工具说明同步：一切可在界面/后端执行的插件功能都用对应对话内工具，禁止以自动电脑操作/CUA、桌面自动化、截图、页面 DOM、模拟键鼠进入/操作/排查知库设置页或插件页；禁止用 shell/Node/Python 直读 `.credentials.yaml`、Cookie、Token、B 站私有写接口，或直接改 local 授权/闸门/状态文件；报错先读后端并最小修复（模型/等级不兼容时用 settings 查真实目录后做最小修复），工具缺失/宿主未提供或权限未开就如实报告，不伪人工、不推给用户可自行完成的事。仅本人安全边界明确为：写授权/写闸与授权流程（enable/begin/confirm/revoke）、Cookie 导入/清除、二维码登录/轮询、语音 API key 写入/清除；账号列表/会话切换/退出/移除与工作区搬移虽已工具化，但必须用户明确要求、先说明影响并 `confirm:true`，agent 不得自行执行；完成任务不自动关闭授权。
- **轮询失败不再整夹扩散。** `watch.runCycle` 对 `EDITORIAL_MODEL_UNAVAILABLE`、`EDITORIAL_TEAM_UNAVAILABLE`、`EDITORIAL_TEMPLATE_INVALID` 这类配置级错误在首条视频失败后即设置 `stoppedBy` 并停止本轮，`limit:1` 不会继续扫完 24 个视频；记录该条真实失败、重试次数与代码，未成功/未评估不消耗“生成篇数”，原有 412/429/AUTH 停止、视频级失败跨夹重试与退避策略不变。`orchestrator` 的修复提示指向 `bili_notes.settings`（阈值/提示词/多信源档位/模型等级），不再让 Agent 去设置页。
- **前后端工具全量对齐审计。** 逐项核对 `plugin/src/http.js` 的 **69 个 HTTP action**、`plugin/client.js` 的 57 个直接/helper API 调用点（其余 12 个是聚合/内部/未直连动作）以及 15 个 Agent 工具的 executor、schema 与指引：**58 个**已有 Agent 工具入口，**11 个**仅本人安全边界（`set_bili_cookie`、`clear_bili_cookie`、`login_qr`、`login_qr_poll`、`speech_set_api_key`、`speech_clear_api_key`、`set_gate`、`enable_write_grant`、`begin_write_grant`、`confirm_write_grant`、`revoke_write_grant`）。相对首轮，本轮补齐的非敏感缺口：`organize_favorites`、`remove_account_local_assets`、`update_workspace_location`、`evidence_frame`、`video_ticket`、`bootstrap/refresh`、`list_accounts/switch_account/logout_account/remove_account`（后者经 account 工具并受确认门保护）；`get_write_grant` 由 `account.status` 的 grant 覆盖，`describe_catalog/get_catalog_entry` 由 catalog 工具覆盖，模板/约定/技能/检索/轮询各由既有专用工具覆盖。完整逐项矩阵、计数与规则见 [agent-tool-alignment-2026-12-25.json](./docs/verification/agent-tool-alignment-2026-12-25.json)。
- **测试与验证（Windows 本机当前工作区，最终）。** 更新/扩展 `plugin/tests/agent-control-tools.test.mjs`（settings 验证旧保存 low 仍被忽略且成文继承宿主 high、显式自定义 low 仍拒绝；account 会话 actions 确认门与 mid 校验；library 新动作白名单、organize 预览/应用确认、清理/工作区确认、evidence_frame 导出真实字节且不返回 base64）；`model-profiles.test.mjs` 改为验证两阶段继承宿主等级、旧 low 忽略、无宿主等级省略字段、显式自定义 low 仅在声明支持时可用；`editorial.test.mjs` 完整两阶段用仅声明 `high/xhigh/max` 的宿主实际发送 `high`；`model-runner.test.mjs`、`lead-wiring.test.mjs`、`agent-contract.test.mjs`、`interaction-smoke.mjs`、browser fixtures 同步新默认与 UI 文案。`npm run verify` 退出码 0，`verify: 6/6 全绿`，随后 `tsc -p tsconfig.json` 通过：单元/契约 **746 pass / 0 fail / 0 skipped**；client-smoke PASS，i18n **1,590**；interaction-smoke **129 pass / 0 fail**；真实 Chrome 157.0.8103.38 browser-smoke **134 pass / 0 fail / 0 page skip**（9 keyboard-only SKIP）；`client.js` **1,520,771 B / 预算 1,572,864 B**，余量 52,093 B，SHA-256 `a62d2aed0445502596100699671c0e1a893f152ff511a9068b66412c503c77d8`。未向真实 B 站账号发送写入，未做真实计费模型调用。
- **最终本地安装（已推送 main；未发新 Release）。** 公开前的最终源码打成 `dsh-zhiku-0.14.0-agent-aligned-20261225.tgz`（836,091 B、65 文件、解包 3,498,297 B、SHA-256 `85965c228571fbeded6ec312a9818bd661f7cf87303cbc05a0fcbe5075e38b89`），经官方 `dsh plugin --profile desktop remove/add` 装入 desktop profile：两命令退出码 0。安装前备份 `~/.dsh/backups/zhiku-desktop-before-agent-aligned-20261225`（71 文件：profile 包/锁文件/配置与旧安装目录；不含用户数据/凭据）；安装副本 65 文件与包及仓库对应文件逐字节一致，`cordis*.yml`/`pnpm-workspace.yaml` 与备份一致，旧正式归档 SHA-256 `697d8ff744a95ebc7e25f0d6ba1f6f8c7dc1e329cdd10b3a22cf56b75a6a35f7` 未改；CLI 安装前后宿主进程列表一致，未强杀/重启、未用 CUA、未读改真实账号。安装副本离线 smoke（临时数据根与 fake 模型/账号/dispatch，传入旧保存 `low`）确认 15 工具、Settings 返回成文 `reasoningEffort:"high"`/`effortSource:"host"`/`inheritedFromHost:true`/无回退字段，library/account 新确认门生效。首轮安装证据 `desktop-install-agent-tools-2026-12-25.json` 及其中 `low` 回退仅作历史记录，已被本轮取代；最终安装核验、smoke 与边界见 [desktop-install-agent-aligned-2026-12-25.json](./docs/verification/desktop-install-agent-aligned-2026-12-25.json)。

## [0.14.0] — 2026-12-25

> 注：本条记录已发布的 0.14.0。其中“两步确认、授权有效期”已在文首 [未发布版本] 中改为单次确认、不设过期。

### 新增

- **每个生成式功能独立配置模型。** 判断（assessment）与成文（synthesis）各自保存提供方、模型、思考等级、团队协作开关及系统/用户提示词。未指定模型跟随宿主当前选择；判断默认继承宿主思考等级，成文当时默认显式 `low`（以上为已发布 0.14.0 的历史行为；当前 main 源码已改为成文也继承宿主当前等级）；自定义路由与显式等级在保存和调用前都向宿主目录核实，不支持的组合不会静默降级。阶段调用结果与 `result.editorial.profiles` 记录提供方、模型、思考等级、模板哈希与配置指纹；判断记录继续按既有存储结构保存实际模型与绑定指纹。
- **提示词默认全文只读，按需显式编辑。** 设置页通过 `get_ai_settings` 获取默认系统/用户提示词全文与模型目录；默认模板存在只读输入框中，只有点「编辑」才能修改，保存/取消/恢复默认均走服务端校验；自定义不能为空，长度受限，任一提示词或模型变化都会改变指纹。
- **团队协作按功能开关与能力探测。** 开关默认关闭；宿主没有面向插件的受限、可隔离且固定 `workspace-write` 的团队执行入口时，后端拒绝执行并明确返回 `EDITORIAL_TEAM_UNAVAILABLE`，界面禁用并解释原因，不会用直连调用冒充团队，也不会创建拥有宿主全部工具的普通 Agent。当前安装的 DSH 属于这种情况。
- **账号写入改为两步授权 + 有序批量。** 授权默认关闭，旧的一键布尔开启或逐对象 `confirm` 不再足够；开启需两次独立确认，授权绑定当前登录 mid、有效期可撤销。有效授权覆盖的写入不再逐笔弹确认，按串行队列、随机间隔、限流熔断逐项执行，保留意图/完成日志、幂等键与只读核对。界面「批量写入（多个对象）」区可一次提交同一动作的多个对象（收藏到同一夹、关注/取关、加入/移出稍后再看），逐项显示结果；未知或未确认结果会停止后续项并锁住再次提交，先只读核对，不盲目重放。
- **扩充账号动作。** 写动作白名单为 13 项：收藏夹新建/重命名/删除/移动、收藏/取消收藏、关注/取关、关注分组新建/重命名/删除/移动、稍后再看加入/移除。新增相应读取与核对接口；删除关注分组等有损操作明确标注不可自动回滚，可在日志与回滚矩阵中查看哪些能回滚、哪些只能人工核对。
- **收藏夹自动同步独立于轮询和手动同步。** 新增只读的收藏夹自动同步调度器与配置 `collections.autoSyncMinutes`（`0` 关，开启为 `1–4320` 分钟，默认 30，旧的周期字段按迁移规则转换）。它使用自己的状态文件、固定网格和退避，不触发做笔记；手动设置/清理登录态会通知它。账号层手动、自动和内部调用共享同一个在途同步请求。
- **轮询改版。** 规则使用 `intervalMinutes`（`0` 关，开启为 `1–4320` 分钟）；旧 `every` 按分钟迁移，旧的 daily 或越界节奏暂停并给出迁移提示。自动轮询默认选择全部收藏夹，只有显式 `autoNote:false` 才退出；「立即运行」与对话手动请求绕过勾选，不记录/消费自动基线，也不改变自动下次运行时间。单轮总上限与每夹上限放宽到 99（默认单轮 2），超过预算的视频保留在待处理队列。

### 验证、打包与发布（Windows 本机实测）

- `npm run verify` 退出码 0，`verify: 6/6 全绿`，随后 `tsc -p tsconfig.json` 通过：单元/契约 **712 pass / 0 fail / 0 skipped**；client-smoke PASS，i18n **1,510** 项；interaction-smoke **128 pass / 0 fail**（含两步授权、直接写入、三类批量、只读核对、自动同步、分功能模型/思考/提示词/团队不可用等真实事件处理器用例）；真实 Chrome **157.0.8103.38** browser-smoke **112 pass / 0 fail / 0 page skip**（77 页 / 112 用例，另有 9 个 keyboard-only 静态项 SKIP，不计通过）。
- 专项包括：模型配置/运行/编辑流程与接线 **63 pass**；账号、日志与新增 v2 写入矩阵 **83 pass**；写入动作 transport **40 pass**；其余契约与接线用例计入上述 712 项。真实 Chrome 还抓到并复测了三处界面问题：批量目标下拉与账号区内下拉的命中高度不足、团队协作复选框 label 仅 20px 高、以及未授权/撤销后 4 个分组下拉仍可操作；均已修复并进入正式包。
- `plugin/client.js` 最终 **1,433,719 B**（1.367 MiB），SHA-256 `7195e0ec5c804918578b36d2dc046896462a5f76b0a1acb8373cd6a6888df271`；单项 JS 预算由 1.24 MiB 明确提高至 **1.5 MiB / 1,572,864 B**，余量 **139,145 B**（已用 91.2%）；没有删除既有界面功能来挤预算。版本同步到根与插件 `package.json`、`package-lock.json`、双 README、`CHANGELOG` 及重新渲染的 `banner.png` / `flow.png`；流程图原来的「先预览、再确认」已更新为两步授权、执行不再逐笔确认，并明确团队当前不可用。
- **正式归档。** 用 `npm pack --ignore-scripts` 从 `plugin/` 构建，发布资产为 `dsh-zhiku-0.14.0.tgz` **771,277 字节、62 个文件、解包 3,256,664 字节**，SHA-256 `697d8ff744a95ebc7e25f0d6ba1f6f8c7dc1e329cdd10b3a22cf56b75a6a35f7`；npm shasum `56b04f4b0c7592d11d757b17adcf212eb2fa1fc1`，integrity `sha512-qmkjIMBjRMpDZBAyTInmmkyL1+P4Ox74gugpA7u/s0Jvg/8cNqs2aaVn9SCli49h/VMogFgZWCtBD+k1Yn7/lQ==`。同名 `.sha256` 为 87 字节，内容与 tgz 实际摘要、文件名逐项核对一致。
- **归档内容校验。** 解压出的 62 个文件与仓库 `plugin/` 逐字节一致（0 差异、0 缺失、0 多余）；包内 `package.json` 与说明均为正式版 0.14.0，说明写明从 GitHub Release 安装及当前宿主团队不可用边界；含新增服务端模块，不含测试、开发文档、截图、日志或归档，文件名与凭据/本机用户路径扫描零命中。
- **GitHub Release 与 CI。** 已创建 Latest Release [知库 v0.14.0 · 分功能模型、授权批量与自动运行](https://github.com/luxiaosen1995/dsh-zhiku/releases/tag/v0.14.0)（非草稿、非预发布），附注标签 `v0.14.0` 指向正式发布提交 `426a9d53d18eb88c29446a555b2638dc863a879a`；只有正式 tgz 与 `.sha256` 两资产，GitHub 下载回本机后与本地资产逐字节、SHA-256 一致。正式提交的 main run `51642019839` 与标签 run `51642024944` 均 `completed / success`；CI 只跑验证与类型检查，不构建或上传归档。未发布 npm。
- **清除旧安装、旧运行数据与旧工作区。** 本机官方 `dsh plugin --profile desktop remove dsh-zhiku` 退出码 0，profile 依赖 21→20、锁文件出现次数 0、`node_modules/dsh-zhiku` 不存在，profile 的 `cordis.patch.yml` 哈希与清理前一致。旧插件数据 22 文件 / 443,094 字节、6 个历史备份目录、profile 遗留旧 tgz、6 条旧插件工作区注册均移入仓库和活动 `.dsh` 之外的私有备份；凭据文件只在原文移除 `BILI_NOTES_BILI_COOKIE` 引用（引用 3→2，文件 18,218→17,839 字节），其他记录 YAML 语义不变。私有备份 46 文件 / 8,562,076 字节含敏感旧凭据副本，未入库、未发布。
- **正式归档全新安装与运行态。** 官方 `dsh plugin --profile desktop add .\dsh-zhiku-0.14.0.tgz` 退出码 0；安装目录为真实目录，版本 0.14.0，62 文件与解包正式归档逐字节一致，`client.js` / `index.js` 哈希与发布门禁相同。运行中的宿主自动重载并首次激活，新的 `plugin-data/dsh-zhiku` 只有 13 个默认文件 / 27,010 字节（两份来源清单、一份空轮询状态、五套模板 JSON 与提示词），无旧收藏索引、笔记、账号、授权或自动同步状态。真实 DSH Desktop 只读打开见空知库（0 收录 / 0 笔记 / 0 待核 / 0 冲突）、登录状态未知；自动轮询已关闭且间隔 0、立即运行灰显；账号写操作关闭且授权未开启；判断跟随宿主模型与当前思考等级、成文跟随宿主模型且默认 `low`，团队勾选禁用并说明宿主缺少受控隔离入口。未点保存、登录、同步、轮询、授权或模型生成。原始截图含宿主/私人侧栏只留本机；去敏记录见 [fresh-install-0.14.0.json](./docs/verification/fresh-install-0.14.0.json)。
- **发布范围。** 正式版本通过 GitHub Release 分发，不发布到 npm；本机 `release/` 仅构建输出且被 Git 忽略，公开下载只使用 Release 资产。
- **未做/未证明。** B站真实写入、关注/分组/稍后再看回滚与真实自动同步只用 fake transport / fake fetch 覆盖，未向真实账号发写请求；真实编辑式模型调用用注入的假模型流验证，没有真实计费调用。团队协作开关、能力探测与拒绝路径已完成，但当前宿主没有受控隔离入口，界面禁用、服务端返回 `EDITORIAL_TEAM_UNAVAILABLE`，未做真实团队执行验收；无字幕转写仍沿用既有本地/云端语音提供方，不属于这两条 LLM 编辑阶段配置。正式归档后的只读空库验收未登录、未同步、未授权写入、未触发自动同步或轮询、未调用真实计费模型。为保留当前会话，没有强行结束或另建全新宿主进程，也没有删除宿主对话历史、日志、附件；自动重载时宿主把两个允许的默认工作区条目连同旧宿主元数据（`createdAt` 与会话关联）写回，旧私人收藏工作区没有复活，侧栏仍保留的旧对话标题属于宿主历史。因此本记录证明插件旧安装/运行数据已清空且正式包在真实界面呈全新默认态，不声称整个宿主 profile 从未使用。

## [0.13.9] — 2026-12-24

### 修复

- **来源总览里可进入的来源行点不动。** 「1 个来源」汇总表的第 01 行 `B站笔记` 原来只是普通 `div`：没有点击处理器、按钮角色、键盘入口或悬停反馈，所以标题与数字看起来像入口，点整行却没有反应。现在分组模式下所有可用来源行都是原生 `<button type="button">`，并保留整行 `bn-kb-parent bn-kb-source` 网格与新增 `bn-kb-source--link`；未接入占位仍不渲染为来源行，调用方没有 `onOpenSource` 时也保持非交互行，不产生死按钮。
- **点击落点不清。** `KbPage` 新增 `onOpenSource`，Workbench 的 `openSourceLibrary` 复用 `selectCollection(null)`，写回 `page: 'library'`、`libraryCollectionId: null`、`libraryFilter: 'all'` 与对应 `readOrigin`，同时关闭抽屉。从收藏夹 `fav_1` 的范围回到总览再点「B站笔记」，进入的是清掉旧收藏夹范围、列出全部笔记的「笔记库」，不是只给名字加下划线或另造一页。
