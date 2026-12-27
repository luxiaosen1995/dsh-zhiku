# 知库优化实施清单（v2 报告的可执行化）

> 依据：`docs/analysis/token-speed-optimization-2026-12-27.md`（v2，370 行，R1–R19 + 17 项源码改动清单）。
> 本文件**只做实施计划，不改任何生产代码**。每项含：改动位置、关键改法、验收标准、回滚方式、风险、工作量、依赖。
> 基线口径：2026-12-27 22:12 快照（49 会话 / 2329 计费步 / 394,449,567 token / 账本 1213 条 / 387 篇笔记 / 445 份 manifest）。

## 0. 实施总则

1. **不动输出内容**：所有改造限于确定性编排、缓存、返回契约与并发调度；笔记正文、证据链、时间戳、模板结构、收藏夹归属与联网核对要求保持等价。
2. **先小范围验证再动工作区**：改代码 → `node plugin/scripts/verify.mjs` 全绿 + `npm run typecheck` → 打 tgz 装到本机 profile → 用一个 20–30 条视频的小收藏夹做对照跑 → 记录指标 → 再扩大。
3. **每项独立可回滚**：优先用开关/版本字段（如 `hashVersion`）保留旧行为，不做破坏性替换。
4. **数据根先备份**：动 `snapshots/`、`notes/.versions/`、`kb.json` 前先整目录备份（参考 0.14.6 的 `~/.dsh/backups/zhiku-before-token-retry-20261227`）。
5. **版本号对齐前置**：`package.json` 的 `version` 仍是 `0.14.0`，而 `CHANGELOG.md` 已到 `0.14.6`——**开工前先把声明位置对齐**，否则后续 patch/minor 会错位。

---

## S0｜零代码动作（今天，收益立即）

| ID | 动作 | 依据 | 验收标准 | 风险 |
|---|---|---|---|---|
| A1 | 完全退出并重开 DSH，激活 0.14.6 后端 | 安装记录写明宿主内存仍是旧实例；实测 3 个 action 返回体零变化 | `settings:update` 回执 < 1 KB；`list_notes` 默认只回摘要；synthesis 超时不再同路由重发整篇 | 会中断仍在运行的 `session-9aeca265`；选无活跃长任务时执行 |
| A2 | 设置页把 `editorial.runtime.concurrency` 1→3 | 平均在飞 2.24、22.6% 时间模型空闲 | 同批耗时削减 40–55%（实测）；429 次数不上升 | **前置检查**：`orchestrator.js:4386 editorialSettingsActive` 必须为 true，否则并发设置完全失效；legacy 路径（`:4477-4494`）整条流水线在全局锁内 |
| A3 | 会话开头锁定 model + reasoningEffort | 单次切换重付 73K–158K 未缓存 input；切换后失效率 76.9% | 运行中模型切换 6 → 0 | 模型不可用时需明确「等待而非换模型」 |
| A4 | 短任务（<10 步）不开 worker；worker 并发压在 DevEco 上限内 | 31 个 worker 触发 7 次 429；2 步 worker 静态占比 97.1% | 429 次数 7 → 0；worker 平均静态占比下降 | 批量吞吐可能下降，需与 S5-F1 配合 |
| A5 | 关闭 `fallbackEnabled`（**需用户决策**） | 备用模型成功率 44.1%，使单条最坏耗时翻倍 | 主模型超时直接死信，不再换路由 | 出稿覆盖率下降；属用户模型策略字段，Agent 不得代改 |

**S0 不做的事**：不重启即改插件代码（宿主内存仍是旧实例，改了也不生效）。

---

## S1｜快照指纹与重复抓取（1–2 天，零模型改动）

### B1 `contentHash` 剥离时间字段（`snapshots.js:510-520`）

- **现状**：第 514 行把 `capturedAt` 放进 `hashObject`，导致同内容重抓必然判为变更（实测 40/40 指纹全变）。
- **关键坑**：仅从 `contentHash` 移除 `capturedAt` **不够**——落盘的 `subtitles.json`、`meta.json`、`hot-comments.json` 自身含 `capturedAt`/`fetchedAt`，`files` 的 sha256 照样变化。实测同 bvid 两份 `subtitles.json` 的**唯一差异字段就是 `capturedAt`**。
- **改法（二选一，推荐 A）**：
  - **A（推荐）**：抓取落盘时把时间字段从内容文件中剥离（移到 manifest 顶层），`files` 哈希自然稳定；`contentHash` 同时移除 `capturedAt`/`updatedAt`，新增 `hashVersion: 2`。
  - **B（保守）**：落盘文件不变，但在计算 `files` 哈希时对每个文件做「规范化内容哈希」（解析 JSON → 删除时间字段 → 重新哈希）。代价是每次多一次解析。
- **迁移**：旧 445 份 manifest 无 `hashVersion`，读取时按 v1 处理；比较复用时用**重算的规范化哈希**，不信任存储的 `contentHash`。
- **验收**：同一 bvid 连续两次抓取 `contentHash` 相同；旧 manifest 读取与面板显示不受影响；`verify.mjs` 全绿。
- **回滚**：保留 `hashVersion: 1` 分支，异常时按旧算法重算。
- **工作量**：0.5–1 天（含迁移与测试）。

### B2 快照复用键改为「该 bvid 已有可用 capture」

- **位置**：`orchestrator.js:3064-3085`（legacy `:4133-4160`）、`snapshot-collect.js:940-1233 collectForNote` 入口。
- **现状**：只有当**笔记自身**已带 `snapshot` 引用时才复用，没有「该 bvid 是否已有可用 capture」的判断。
- **改法**：在 `collectForNote` 入口先查该 bvid/part 的最新 capture，按「规范化内容哈希 + TTL」判定是否复用；命中则跳过抓取与视频下载。
- **验收**：重复抓取 58 → 0；重复视频下载 ~1.04 GB → 0；`snapshots/` 目录不再因重做成文而增长。
- **风险与缓解**：复用旧 capture 会让「视频更新后重新取证」失效 → 用内容哈希 + TTL（建议 TTL 7 天）双判定，并提供显式 `refresh` 入口；`frames.js:118` 的抽帧缓存绑定 `captureDir`，换 capture 需重抽。
- **工作量**：1 天。

### B3 视频备份改按需（**需用户决策**）

- **依据**：快照 8.54 GB 中 8.464 GB（99.1%）是视频备份（270 个文件），模型实际需要的证据合计仅约 76 MB。
- **改法**：默认只抓字幕 + 热评 + 弹幕 + 页面；`videoBackup` 仅在用户显式请求原片回查/抽帧时下载。面板标注「未备份原片」。
- **收益**：磁盘释放约 8.4 GB；每次重抓省去 480p 下载（20–57 MB/视频）。
- **风险**：原片回查与抽帧功能需要先触发下载；建议保留设置项 `snapshot.videoQuality` 的现有语义，新增 `videoBackupMode: on-demand|always`。
- **工作量**：0.5 天。

### B4 重复原片可自动清理

- **位置**：`snapshots.js:1985-1986 pruneSnapshots`（含视频的 capture 调 `pruneCaptureContentsPreservingVideo`，重复原片永不回收）、`http.js:2567`（唯一手动入口）。
- **改法**：清理策略改为「同一 bvid 的历史 capture 中，与最新 capture 内容哈希相同的历史副本可回收」，并提供自动触发（低频、与 poll 解耦）。
- **验收**：释放约 1.04 GB；不误删在用 capture；`pruneSnapshots` 有测试覆盖。
- **工作量**：0.5 天。

---

## S2｜评估/成文缓存（1–2 天）

### C1 `materialHash` 稳定化 + 指纹移除 `provider/model`

- **位置**：`orchestrator.js:2639-2649`（`materialHash`）、`:2650-2659`（`editorialFingerprint` 叠加 `provider/model`）。
- **现状**：`materialHash` 含顺序敏感的 `danmaku.map(r => r.text)` 与 `comments.map(r => r.text)`；指纹含 `provider/model` → 换模型或弹幕顺序变化即全量失效。
- **改法**：

```js
const materialHash = sha256(JSON.stringify({
  bvid, part, title, description: video.description ?? '', provenance, transcriptRows,
  danmaku: [...new Set(danmaku.map((r) => r.text))].sort().slice(0, TOP_N),
  comments: [...new Set(comments.map((r) => r.text))].sort().slice(0, TOP_N),
  external: [],
}))
// editorialFingerprint 不再传入 provider / model
```

- **取舍（需你确认）**：排序去重意味着「新增一条评论/弹幕」不再触发重做。若要保留这种敏感性，改用「实质内容集合哈希」（对去重集合取哈希，不做 Top-N 截断），代价是热点视频更易失效。
- **验收**：同一视频在弹幕顺序变化后指纹不变；切换模型不再让内容判断失效。
- **工作量**：0.5 天。

### C2 `included` 命中短路 + 重复笔记检查前移

- **位置**：`orchestrator.js:2661-2664`（仅 `not_worthy`/`insufficient` 短路）、`:2965-2980`（重复笔记检查在合成之后）。
- **改法**：

```js
const cached = findAssessment(store.paths, { bvid: video.bvid, part, fingerprint })
if (cached && (cached.status === 'not_worthy' || cached.status === 'insufficient')) {
  return skipResult(cached, { cached: true })
}
if (cached?.status === 'included' && cached.noteId && noteExists(cached.noteId) && !forceRefresh) {
  return existingNoteResult(cached)      // 复用既有笔记，不进模型链路
}
```

- **验收**：成功后再 run 的 bvid 116 → 0；冗余成功调用 377 → <50。
- **风险**：R6 的 42 篇**必要重做**不能被误拦 → `forceRefresh` 显式旁路 + 审计日志记录每次短路。

### C3 缓存容量与淘汰策略

- **位置**：`editorial-store.js:21`（`MAX_RECORDS=300`，实测 300/300 满、300 个不同指纹、持续淘汰）、`:144 findAssessment`、`:157 recordAssessment`。
- **改法**：容量提到与视频总量匹配的量级（建议 5,000 或按 bvid 总量动态），改 LRU；`findAssessment` 建立 `bvid:part` 索引避免线性扫描。
- **验收**：`assessments.json` 不再持续淘汰；`findAssessment` 耗时下降。

### C4 单 bvid 终身尝试闸门

- **依据**：单组最高 29 次调用（`BV1qz4y1t7AE`）；20–29 次尝试的样本集中在少数 bvid。
- **改法**：记录单 bvid 的累计尝试次数，超过阈值（如 12 次）进入终身死信，除非用户显式 `forceRetry` / `forceRefresh`。
- **验收**：单 bvid 最大调用次数 29 → ≤12。

**S2 合计收益**：冗余成功调用 377 次 / 15,835,699 token / 7.21 h（占插件侧 52.4%）的主体可被剪除。**注意**：超时调用的 usage 为 0，省超时几乎不省插件 token，收益主要来自冗余成功调用。

---

## S3｜工具返回契约（2–3 天，最大 token 杠杆）

| ID | 改动位置 | 改法要点 | 验收 |
|---|---|---|---|
| D1 | `tools.js:153-164 renderJson` | 增加 `maxChars`（默认 24,000，低于 spill 阈值 24,847）与字段白名单；超限返回明确错误码而非半截 JSON | 不再出现 `(Omitted N bytes…)` |
| D2 | `http.js:1284`、`store.js:855-885`、`tools.js:2681` | `list_notes` 支持 `filter` 为对象**或字符串 bvid**（兼容现有 Agent 行为），实现 bvid/关键词过滤 + 游标分页 + 摘要投影；工具描述写明参数类型 | 传 `{"filter":"BV..."}` 返回单条；上下文工具返回明显下降 |
| D3 | `library.get_note` | 增加 `fields` 投影（`meta|outline|claims|body`）；批量比对场景默认只回元数据 | 633 次调用中重复读取（156 次）可被投影消除 |
| D4 | `tools.js:2267-2285`、`model-profiles.js:629-682,369-426` | `settings.get` 增加 `sections` 白名单；模型目录与模板提示词拆为按需只读 + TTL 缓存 | 96 次调用省 4–5 MB；不再每次重算模型目录 |
| D5 | `orchestrator.js:4522-4588`、`snapshots.js:1350-1432`、`tools.js:1838`、`watch.js:1766-1800` | `status` 拆为轻量心跳（工作区/队列/失败计数/版本）+ 按需诊断；`summarizeSnapshots` 加 mtime/TTL 缓存；复用 `http.js:1182-1200` 的 10 s depsCache，不再每次 spawn `where` | 单次 247 KB → ~2 KB；消除 70 次截断与 41,830 次 manifest 读 |
| D6 | `http.js:976-1180 buildBootstrap` | Agent 侧提供最小 bootstrap（workspace/gates/watch.selection/计数），面板保留完整版 | 21 次调用省 ~1 MB 与 21×445 次 manifest 读 |
| D7 | `tools.js:1556-1613`、`watch.js:2548-2572,1012-1073,2415` | `enrichWatchResult` 从 kb 摘要取 `templateId`（不再读整篇 note）；`poll` 返回 cursor 分页 + skips 按 reason 聚合；`watch-state` 按批落盘 | 大批量 poll 返回体与磁盘 IO 下降 |
| D8 | `tools.js:910-938,1070,1169`、`contracts.js:799` | `toNoteSummary` 补 `templateId` 索引，`templates` 列表直接由 kb 统计 | 消除 O(N) 全笔记文件读 |
| D9 | 工具描述（`tools.js:119-142` guidance 与各工具 description） | 明确要求「不要 `slice`/`JSON.stringify` 截断插件返回，直接使用结构化字段」；批量任务「一次 `poll` 推进整批」 | Agent 侧截断比例下降（当前 76.0 MB 中仅 8.4% 被取出） |

**S3 合计验收**：上下文内工具返回 6.42 MB → **<2 MB**；宿主截断 512 次 → **<20**；spill 落盘 257 MiB → **~0**；步均 token 169,364 → **<120,000**；按 R1 记账口径可省约 **100–175M cacheRead（25–45%）**。

---

## S4｜成文链路与 ASR（3–5 天）

| ID | 改动位置 | 改法要点 | 验收 |
|---|---|---|---|
| E1 | `editorial-prompts.js:134-152,286-313`、`orchestrator.js:2538-2600,2806-2857`、`template-prompts.js:25-228`、`sources.js:132-156` | 用已有 `detectTemplateId`（`orchestrator.js:2786`）锁定单模板，只注入 1 套指南（当前 7 套共 14.3k 字符，共享常量重复 7 遍 = 12,320 字符）；公共规则提到系统层一次；复用 `dedupeNoise` + 社区证据 top-N；assessment 只给字幕+标题+简介+精选样本 | 单次 synthesis 省 7–15K token；合计 5.1–11M |
| E2 | 新增分块与 checkpoint | 长材料按字节预算 map-reduce 分块（借鉴 BiliNote `request_chunker.py`、`universal_gpt.py:233-339`），逐块原子落盘，超时只补未完成块 | 240 s 超时率下降；单次中位 51,295 token 下降 |
| E3 | `orchestrator.js:2115,2336-2388`、`editorial-selfheal.js:196-254`、`orchestrator.js:873-930,1217-1494` | 模糊对齐/就近消歧扩展到 transcript（当前只修 danmaku/comment，而草稿 132 条错误中 114 条是字幕引文）；`mapEditorialDraft` 不再因一条错整批失败；重试只发局部 diff 而非全证据 + 模板指南 | attempt≥2 成功调用 161 次 / 9.36M token 中的 60–80% 可省 |
| E4 | `speech.js:350-446`、`orchestrator.js:2428,1810-1835,1822` | 转写结果按 `provider+language+chunkSeconds+音频指纹` 落盘缓存；分块逐块 checkpoint（`.tmp→rename`）；`materialCache` 失败也缓存短 TTL；命中缓存仍写侧车 | 至少 6 个视频的重复 ASR 省掉；「最后一块失败」代价 100% → 1/N |
| E5 | 语义约束变更门禁 | `tier`、提示词等会改变输出语义的设置，Agent 侧一律要求用户确认（R6 的真正拦截点——42 篇返工是 community 档产出，「web 档必须含外链」门禁不会触发） | 语义类设置被 Agent 改写次数 0 |

---

## S5｜队列与宿主侧（1–2 周，部分需宿主配合）

| ID | 改动 | 依赖 | 验收 |
|---|---|---|---|
| F1 | 插件内建异步作业队列 + `start_batch/get_progress/get_result` 三段式接口 + 确定性批量计划（从收藏夹 `entries` + `notes` + `assessments.json` + `watch-state.json` 算出待处理清单、模板映射、归属、重复项与死信）；`poll` 一次推进整批并返回精简汇总。**宿主已有后台作业形态可参考**（实测 `job/registered` 8 / `job/settled` 8） | S1 + S2 + S3 | 单步阻塞 <5 分钟（消除 3.82M 未缓存 input，等价 38–95M cacheRead）；`run`/`poll` 阻塞 76.08 h → <15 h；计费步 2329 → <900 |
| F2 | 重试延迟取 `max(本地退避, providerRetryAfterMs)`；worker 并发压在账号上限内 | — | 429 次数 7 → 0；不再出现 1.2–1.4 s 后立即重试 |
| F3 | 静态上下文裁剪：移除与知库无关的 run_code SDK 声明（GitHub 50 个 / openviking 44 个 / 通用 harness 103 个，合计 126,521 B = 85.5%）。**不得削减知库工具描述**（直接决定 Agent 行为） | 宿主支持 | 静态基数 59.0K → <42K token/步；省 41.3M（10.5%） |
| F4 | worker 使用精简系统提示 | 宿主支持 | 1,063 步省 33.7M |
| F5 | openviking 记忆注入改为会话首条一次；`available-memories` 目录清单改索引/摘要 | 宿主/记忆系统 | 省 15–24M（4–6%） |
| F6 | compaction 改为按 cacheRead 阈值触发（>200K 即压缩）；`prune` 更激进 | 宿主 | 每次压缩把每步 cacheRead 降约 250K token 的收益更早兑现 |
| F7 | `kb.json` 拆为轻量索引 + 独立检索库；`store.js:532 readKbMarkers` 复用同一次解析；版本文件改增量或设上限（≤3 版） | — | 单篇写入 4.8 MB → <200 KB。**收益小（每次省 34 ms），低优先** |

---

## 明确不做（避免在噪音上花时间）

| 项 | 不做的理由 |
|---|---|
| 收藏夹自动同步优化（`account.js:2330-2338`、`reconcile.js:263-267`） | 每周期约 0.4 s CPU + 38 次文件写；48 周期/天 ≈ 19 s/天 |
| `watch-state.json` 写放大 | 单轮约 360 KB，相对 8 分钟 poll 预算可忽略 |
| Markdown 导出改造 | `store.js:911 refreshStoredMarkdown` 已按内容比对重写，属设计内 |
| 语义相似缓存（GPTCache 语义模式） | 笔记必须逐条证据可溯源，语义复用会破坏可回查性 |
| 引入 BullMQ / Redis / GPTCache 服务 | 本地单进程插件形态，新增外部服务违反部署约束 |
| 重写模板选择/归类/去重判定 | `templates.js`、`collections.js`、`note-lifecycle.js`、`reconcile.js`、`collection-autosync.js` 本就是确定性实现 |

---

## 依赖顺序与建议排期

```
S0（今天，零代码）
 └─ S1 快照指纹：B1 → B2 → B4（B3 需用户决策，可并行）
 └─ S2 评估缓存：C1 → C2 → C3 → C4（B1 与 C1 可并行，不同文件）
     └─ S3 返回契约：D1 → D2/D3/D4/D5/D6 → D7/D8 → D9
         └─ S4 成文链路：E1 → E2 → E3/E4/E5
             └─ S5 队列与宿主：F1（依赖 S1+S2+S3）→ F2 → F3/F4/F5/F6 → F7（可选）
```

**为什么这个顺序**：S1/S2 先消除「重复抓取 + 重复成文」，它们不改变 Agent 可见信息、风险最低且收益最大；S3 改变 Agent 可见信息，需要 smoke 验证；S5 的队列跑的是 S1–S3 之后已经去重、已经瘦身的计划，收益才能叠加。

## 验收实验设计（S0 之后、S1 之前先跑一次基线）

- **样本**：2 个收藏夹各 25–40 条视频，随机分为对照组与实验组，**同一模型与同一 tier**。
- **「输出效果等价」的可操作判定**：① 模板必需字段齐备率 100%；② 每条 claim 至少 1 条可回映到字幕/评论原文；③ web 档注意事项含联网核对结论的比例与对照组一致；④ 收藏夹归属正确率 100%；⑤ 人工盲评 10 篇判定「无明显质量下降」。
- **统计指标**：token/计费步、未缓存 input、截断次数、阻塞时长、每篇墙钟、失败率；两组各跑 2 轮取中位数。
- **发布流程**：改代码 → `verify.mjs` 全绿 + `typecheck` → 打 tgz → 本机 profile 安装 → 小收藏夹对照跑 → 备份数据根 → 升版本号（patch/minor）+ 写 CHANGELOG（时间精确到分）→ 提交。

## 版本号建议

| 阶段 | 建议版本 | 理由 |
|---|---|---|
| S1 + S2 | `0.14.7`（patch） | 纯修复，不改变用户可见行为 |
| S3 | `0.15.0`（minor） | `list_notes` filter 生效、返回体结构变化属用户可见行为变更 |
| S4 | `0.15.1`（patch） | 成文链路内部优化 |
| S5 | `0.16.0`（minor） | 新增后台作业队列与批量计划接口 |

**前置**：先把 `package.json` 的 `version` 从 `0.14.0` 对齐到 `0.14.6`，否则后续升降会错位。
