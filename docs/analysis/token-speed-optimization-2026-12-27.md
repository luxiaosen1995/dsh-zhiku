# 知库插件 token 与速度优化审计报告

> 证据基线：2026-12-27 22:12（北京时间）。全部数字来自本机落盘的一手记录，非估算推断：
> - DSH 会话：`C:\Users\78221\.dsh\sessions\*zhiku*\**\session.v4.jsonl.zstd`（49 个会话，zstd 压缩 JSONL，7-Zip 24.09 `x -so` 流式解压，逐条解析 `assistant/message.data.usage`、`tool/call`、`tool/result`、`tool/ptc-dispatch`、`plugin:timeline/request`）。
> - 插件模型调用账本：`C:\Users\78221\.dsh\plugin-data\dsh-zhiku\知库\B站笔记\local\model-calls.ndjson`（1213 条真实请求）。
> - 业务状态：`local/assessments.json`、`local/watch-state.json`、`local/settings.json`、`notes/`（387 个文件）。
> - 插件源码与发布记录：`plugin/src/`、`README.md`、`CHANGELOG.md`、`docs/verification/token-retry-0.14.6-install-2026-12-27.json`。

## 一、成本结构：问题不在你以为的那一层

先问一个容易被直觉带偏的问题：「3.94 亿 token 是插件调大模型调出来的吗？」账本给出的答案是否定的。

| 层级 | 规模 | token / 耗时 | 说明 |
|---|---:|---:|---|
| **DSH 宿主代理循环**（49 个 zhiku 会话） | 2329 步，2209 次 `run_code` | **394,449,567 totalTokens**，其中 cacheRead 387,381,340（**98.21%**）、直连 input 5,165,584、output 1,902,643；步均 **169,364 token** | 真正的大头。单会话 1e781c13 达 87.12M / 352 步；a806ca40 52.74M（与 CHANGELOG 0.14.6 记录的 52,735,250 精确吻合） |
| **插件自身模型调用**（`model-calls.ndjson`） | 1213 次，覆盖 200 个 bvid / 347 个 `(bvid, stage)` 组 | **30,216,126 token**，累计等待 **41.69 小时** | 仅占宿主 token 的 7.7%，但决定了整条流水线的墙钟进度 |
| **宿主额外时间线模型调用** | 271 次 `plugin:timeline/request`（purpose=`timeline-report`），其中 **89 次超时失败（32.8%）** | 1.05 MB prompt；164 次成功生成耗时 1.85 h（均 40.6 s、P95 96.2 s），连失败等待约 4–5 h | 平均每 8.6 步就总结一次历史，与步数线性正相关；步数下降即同步消失 |

**结论**：要「大幅减少 token、大幅提速」，第一杠杆不是改写提示词，而是**减少进入宿主上下文的字节数 + 减少代理步数 + 消除同步阻塞轮询**。

## 二、根因量化（按贡献排序）

### R1. 工具返回文本被后续每一步缓存重读 —— 解释 69.4% 的 cacheRead

对 49 个会话做逐步累积拟合：以「截至该步结束已产生的 `tool/result` 累计字节 × 步数」为自变量、实际 `cacheReadTokens` 为因变量，得系数 **0.410 token / (byte·step)**，解释度 R²≈0.93，**可解释全部 cacheRead 的 69.4%**。剩余约 30.6% 来自系统提示、9.6 KB 工具定义、历史 assistant 消息等常驻上下文。

上下文是**单调累积**的，所以「少一步」与「少一字节」的收益互相放大：仍在运行的 `session-9aeca265` 第 6–7 轮，单步 token 从 187,523 连续递增到 281,987（+50.3%），中间没有下降。按此模型推算工具返回体瘦身的直接收益（其余条件不变；全部 `ptc-dispatch` 返回合计 76.0 MB）：

| 工具输出缩减比例 | 预计节省 cacheRead | 占总 cacheRead |
|---:|---:|---:|
| 30% | ~80.2M | 20.8% |
| 50% | ~133.6M | 34.7% |
| 70% | ~187.0M | 48.6% |
| 90% | ~240.5M | 62.5% |

而当前工具返回体高度集中在少数几个 action（全部 `ptc-dispatch` 返回 76.0 MB）：

| 工具 / action | 调用次数 | 返回总量 | 平均单次 | 问题 |
|---|---:|---:|---:|---|
| `bili_notes.library:get_note` | 633 | **32.56 MB** | 51.4 KB | 347 个 note id 被读 633 次，156 个被读 ≥2 次（最高 8 次跨 5 会话）；多数场景只需标题/归属/模板/是否已存在 |
| `bili_notes.library:list_notes` | 210 | **14.57 MB** | 69.4 KB | 189 次无筛选参数；传 `{"filter":"BV..."}` 的返回体（73,793 B）与无参（73,793 B）**完全一致**，filter 未生效，每次全量回显 |
| `bili_notes.settings:get` | 96 | **6.14 MB** | 64 KB（近期实测 87 KB） | 返回整份设置 + `editorial` 能力目录 + 提示词；`settings.json` 磁盘仅 11.5 KB，其中 synthesis.prompt.user 8.3 KB |
| `bili_notes.status` | 94 | **4.10 MB** | 43.6 KB（最高 51.4 KB） | 每次 `run_code` 重复拉全量状态 |
| `bili_notes.settings:update` | 42 | **2.56 MB** | 61 KB | 0.14.6 已改精简回执，但**未激活**（见 R6） |
| `bili_notes.library:list_assessments` | 28 | 1.38 MB | 49 KB | 每次全量评估表 |

仅前 5 项即占工具返回体 **59.9 MB（占全部 ptc 返回 76.0 MB 的 78.9%，占 bili_notes.* 子工具约 85%）**。

**Agent 端手写确定性过滤的铁证**：2209 次 `run_code` 中，645 次（29.2%）包含 `.filter(`、555 次（25.1%）包含 `for ... of`、481 次（21.8%）包含收藏夹归属逻辑。典型代码（真实摘录）：

```js
const all = await tools["bili_notes.library"]({ action: "list_notes", payload: {} });
const notes = all.notes || [];
const hits = notes.filter(n => n && n.source && String(n.source.bvid || "").toUpperCase() === "BVRBTH6AEYG");
```

为了判断「某个 bvid 是否已有笔记」，Agent 先把全量 73 KB 笔记列表拉进上下文，再在 JS 里逐条过滤——而 `list_notes` 明明收到了 `{"filter":"BV..."}` 却忽略该参数。这类「数据全量进上下文 → Agent 写确定性代码筛选」应整体下沉到插件后端，做成带索引的精确查询与批量计划接口。

### R2. 同步阻塞调用吃掉了 79.4% 的代理步时间

按 `tool/ptc-dispatch-start` → `tool/ptc-dispatch` 实测耗时：

| 工具 | 次数 | 累计阻塞 | 平均 | P95 | 最长 |
|---|---:|---:|---:|---:|---:|
| `bili_notes.run` | 640 | **49.06 h** | 275.9 s | 600.0 s | 854.2 s |
| `bili_notes.poll` | 126 | **20.35 h** | 581.5 s | 1808.7 s | 3500.3 s |
| `wait_agent` | 214 | 6.67 h | 112.2 s | 300.0 s | 300.0 s |

三项合计 **76.08 h**，占全部 2348 个 step 时长 95.86 h 的 **79.4%**。每阻塞一次，宿主就要在下一步重读约 169K token 上下文——**慢和费 token 是同一个根因的两面**。

### R3. 重复调用大模型：同一视频/笔记被反复处理

`model-calls.ndjson` 中：200 个 bvid 产生 1213 次模型调用；347 个 `(bvid, stage)` 组里 **226 组发生重复调用**，占 1092 次、26.82M token（**88.8%** 的插件侧 token）。单组最高 29 次（`BV1qz4y1t7AE`，16 次成功、1.42 h），其次 21、20、19 次。

- **决定性证据：重复不是「失败才重试」，而是「成功之后又重做」**。账本共 490 个独立 `runId`；116 个 bvid 对应 >1 个 `runId`，涉及 **1060 次调用、25.91M token、37.84 h**；而这 116 个 bvid **全部至少有一次成功的 run**。典型如 `BV1qz4y1t7AE` 成文成功 16 次、`BV1raRmBME5G` 被 `run` 11 次跨 4 个会话。
- `bili_notes.run` 侧同样重复：333 个 bvid 被 run 637 次，154 个 bvid 被 run ≥2 次。
- 评估侧：`assessments.json` 300 条记录 / 266 个 bvid，32 个 bvid 有多条评估记录；`BV1vLR9B5EGQ` 评估调用 18 次（6 次成功）。当前 `assessment.enabled:false`，但历史已消耗 479 次调用、12.69M token。

### R4. 成文阶段超时与失败重试主导插件侧等待

| 阶段 | 成功 | 失败 | 累计等待 | token |
|---|---:|---:|---:|---:|
| `synthesis` | 259 | **475** | **37.86 h** | 17.53M |
| `assessment` | 439 | 40 | 3.83 h | 12.69M |

失败码：`EDITORIAL_MODEL_TIMEOUT` **380 次，24.60 h**（平均 233 s/次，每次吃满 240 s 预算）；`FAILED` 79 次 1.38 h；`ABORTED` 53 次 1.49 h；`EMPTY` 3 次。按模型看：`qwenwork/flash` 750 次成功率 64.3%、`doubao/acp-deepseek-v4-1-flash` 297 次 44.1%、`deveco/DeepSeek-V4.1-Flash-1214` 160 次 49.4%。

注意 `attempt` 分布：synthesis 1/2/3/4 次分别为 329/258/131/16——**405 次是第 2 次及以后的尝试**，其中既有旧版超时自动换路由重发，也有 Agent 在会话间反复手动重试。

### R5. 调用模式是「逐条串行 + 每步重新决策」

`run_code` 的插件调用签名中，`('run',)` 单工具占 600 次、`('library',)` 312 次、`('poll',)` 66 次；`run_code` 内嵌调用统计：`bili_notes.run` 657、`bili_notes.library` 487、`bili_notes.settings` 141、`bili_notes.status` 98、`bili_notes.poll` 96。典型模式是「一次 `run_code` 调一条 `run` 或短预算 `poll` → 阻塞 4–10 分钟 → 下一步重新查 settings/status/library 再决策」，而不是「一次调度推进整批」。

当前生产 `settings.json` 中 `editorial.runtime.concurrency = 1`（README 默认 3）、`fallbackEnabled = true` 且配置了备用模型，进一步放大串行等待与双路由耗时。

### R6. 0.14.6 的省 token 改动尚未真正激活

安装记录 `docs/verification/token-retry-0.14.6-install-2026-12-27.json`（2026-12-27 14:54，commit 8953451）明确写着：**「正在承载会话的 DSH 进程内存仍是旧插件实例，需要完全退出并重开 DSH 后新后端代码才生效。未强制退出宿主。」**

对仍在运行的 `session-9aeca265` 以 14:53 为界做前后对比：

| action | 安装前平均 | 安装后平均 | 结论 |
|---|---:|---:|---|
| `settings:get` | 87,439 B ×3 | 87,484 B ×8 | 未变 |
| `status` | 51,364 B ×4 | 51,356 B ×12 | 未变 |
| `library:list_notes` | 70,360 B ×2 | 70,426 B ×3 | 未变 |

所以「省时省 token 已做完」这个印象是错的：**0.14.6 的代码在磁盘上，但运行中的宿主没有加载它**。这是成本最低、见效最快的第一项。

### R7. 一次语义误读引发 42 篇返工 —— 单场烧掉约 1.33 亿 token

这是「重复调用大模型」之外的另一种重复：**把用户约束理解反了，然后整批重做**。

- 12-26 14:41 `0d108e6a` seq=383 把「注意事项中没有网络搜索网络资料进行核对」读成「不做联网核对」，14:57 seq=444 将 `editorial.synthesis.tier` 由 `web` 改为 `community` 并改写提示词；15:47 seq=634 启动 8 个并行 worker，按 community 档重写 60 条旧笔记 + 216 条新视频，**8 个 worker 合计 5,593,894 token**；累计 42 篇笔记被改成无联网核对版本。
- 12-26 17:14 `a806ca40` seq=833 纠偏（「你的要求是注意事项要体现联网核对」），恢复 `web` 档与 `max` 思考强度，明确「上一轮改成无联网核对的 42 篇待全部重做」；17:29 seq=982 分派 6 个修复 worker（41 条），**合计 74,601,665 token、312 次 `bili_notes.run`**；主会话 `a806ca40` 自身 **52,735,250 token**。
- 仅这三条线合计 **132,930,809 token（≈1.33 亿，占宿主 394.45M 的 33.7%）**，还不含误读会话自身 16.02M 与后续审计主线 87.12M。同一「做成笔记」任务在 12-25 23:27 → 12-27 16:52 间被重复下达 **14 次**，跨越至少 14 个会话（25 个真实话轮中）。

**这给出一个常被忽略的结论**：在「输出效果不变」的目标下，最大的浪费不是模型不够快，而是**硬性约束没有固化为确定性门禁**。用户要求「注意事项体现联网核对」，若产出时有一条静态校验（缺外部来源链接/核对结论即拒绝落盘），误读在第一条笔记就会被拦住，而不是扩散到 42 篇再花 7,460 万 token 回滚。

## 三、优先优化点（按投入产出比排序）

> 目标约束：**输出效果不变**——笔记正文、证据链、时间戳、模板结构、归属收藏夹与联网核对要求均保持等价于现状；所有改造限于确定性编排、缓存、返回契约与并发调度，不改变提示词语义与证据严格度。

### P0｜先激活 0.14.6 并改正当前配置（零代码改动，当日生效）

- **触发场景**：宿主进程自 0.14.6 安装以来未重启；生产 `settings.json` 仍是 `concurrency:1`、`fallbackEnabled:true`。
- **动作**：完全退出并重启 DSH 使 0.14.6 后端生效；由用户在设置页把 `concurrency` 从 1 调到 3–4（README 默认 3，插件侧已支持同夹并发与同 BVID 去重），并评估关闭 `fallbackEnabled`（备用模型成功率 44.1% 且使单条最坏耗时翻倍；需用户决策，因属于模型策略保护字段）。
- **预期收益**：`settings.update` 与 `list_notes` 默认回执立即瘦身（此前 40–50 KB/次、69 KB/次）；并发 1→3 在同批 3 条时理论墙钟降至约 1/2.5–1/3（模型与网络 IO 可并行，写锁串行，保守估计 40–55% 提速）；超时不再自动整篇重发，直接削减 380 次超时中的自动重发部分（24.60 h 中的相当比例）。
- **风险**：重启会中断当前会话（9aeca265 仍在运行），需在合适时机执行；并发提升会增加模型侧并发限流风险，建议先 3；关闭备用会让主模型超时直接进死信而非换模型出稿，属于输出覆盖率与耗时之间的权衡，须由用户确认。

### P1｜工具返回契约全面瘦身与确定性筛选（最大 token 杠杆）

- **具体模块与触发场景**：根因在 `plugin/src/tools.js:153-164` 的 `renderJson`（全量 `JSON.stringify(value, null, 2)`，无字段白名单/字符上限）及 `plugin/src/tools.js:2233-2254`（0.14.6 仅对 `list_notes` 加了 `includeBody` 开关，**`filter` 仍未生效**）。具体 action 见上表 R1，重点：
  1. `library.list_notes` 实现 `filter` / `collectionId` / 游标分页与字段投影（当前传 `filter` 无效），默认只回摘要；Agent 需正文时按 id 精确 `get_note`。
  2. `library.get_note` 增加 `fields` / `sections` 投影（如 `meta|outline|claims|body`），批量比对场景只返回标题、bvid、模板、更新时间、收藏夹归属与导语；633 次调用中约 156 次为重复读取同一笔记，可在 `run_code` 单次执行内做本地缓存复用。
  3. `settings.get` 增加 `sections` 白名单（如 `reading|snapshot|editorial.runtime.summary`），不再每次回显 8.3 KB 合成提示词与完整能力目录；提示词全文只在设置页/编辑时读取。
  4. `status` 拆分为轻量心跳（工作区、队列数、失败数、版本）与按需全量诊断。
  5. `library.list_assessments` 支持按 bvid/时间/状态过滤与只回计数+命中项。
- **预期收益**：按拟合模型，工具输出总量缩减 50–70% → **约节省 134–187M cacheRead token（35–49% 宿主总 token）**；若同时降低步数，收益还有乘数效应。
- **风险**：Agent 依赖某些字段做判断，投影字段不全可能导致二次调用（N+1）；需在工具描述中明确默认投影与按需取全文的参数，并用契约测试保证 `includeBody/includeSettings` 等显式开关可用。输出笔记内容本身不变。

### P2｜把「逐条同步 run / 短轮询」改为插件内后台作业队列 + 确定性批量推进

- **触发场景**：640 次 `bili_notes.run` 阻塞 49.06 h、126 次 `poll` 阻塞 20.35 h（`plugin/src/tools.js:2623` 默认 8 分钟预算）；`run_code` 600 次只调单条 `run`；`plugin/src/tools.js:139` 自述「每一步都会让宿主重读整段上下文」。值得注意的是，`:139` 的「省时省 token 批量用法」提示词**已经存在**，但实测 Agent 仍逐条调用——说明仅靠提示词约束无效，必须由工具契约与后端作业形态强制收敛。
- **改造方向**：
  1. 插件内建异步作业队列与 `start_batch / get_progress / get_result` 三段式接口（后台推进、落盘进度、完成后一次性回执），替代「Agent 阻塞等待 → 宿主持久重读上下文」。这与 README 已列出的未做项一致。
  2. 批量筛选与分组用确定性代码完成：从收藏夹 `entries` + `notes` + `assessments.json` + `watch-state.json` 直接算出待处理清单、模板映射（餐饮教程→`recipe`）、目标收藏夹归属、重复项与失败死信，一次性返回结构化计划，不让 Agent 逐条试探。
  3. `poll` 支持一次调用内推进整批并返回精简汇总（成功/失败/死信 bvid 列表 + 耗时），消除 `while` 大循环与反复 `maxDurationMs` 续期。
- **预期收益**：阻塞等待从 76.08 h 大幅压缩（模型与抓取时间仍存在，但不再占用宿主每一步的上下文重读）；若步数从 2329 降到 600–900 量级，按步均 169K 估算，宿主 token 可再降 **50–70%**，与 P1 叠加后总降幅有望达 **75–85%**；同时因不再每 8–10 步触发一次 `timeline-report`，271 次额外 LLM 总结同步下降。
- **风险**：长驻后台作业需要崩溃恢复、幂等与取消语义；当前插件明确「不支持多进程并发写同一数据根」，需在单进程内实现并复用现有短提交锁；进度查询本身也要精简回执，避免变成新的轮询开销。

### P3｜消除重复模型调用：结果缓存 + 内容指纹 + 死信闸门

- **触发场景**：116 个 bvid 在已有成功 run 的前提下又被重复发起（1060 次调用、25.91M token、37.84 h），226 个 `(bvid, stage)` 组存在重复调用；`run` 同一 bvid 最多 11 次。
- **改造方向**：
  1. 把 `editorial-store.js:21/144/157`（`MAX_RECORDS=300`、`findAssessment`、`recordAssessment`）与 `orchestrator.js:2661-2664` 的**仅负向缓存**改为按 `bvid + part + 快照指纹 + 模板版本 + tier + 策略版本` 的**正向幂等缓存**：命中 `included` 且 `noteId` 有效直接返回既有笔记；把 `orchestrator.js:2965` 的重复笔记检查前移到 `2661` 之前；扩大容量并改用 LRU；`materialHash` 去掉易波动的弹幕/评论字段。参考 BiliNote `universal_gpt.py:98-153,233-339` 为 synthesis 分块落 checkpoint，超时只补未完成块。
  2. 把 Agent 侧的 `forceRetry:true` 与手动换模型纳入显式审计与冷却；成功成文后写入不可重复消费标记，防止规则/模板切换导致整批无差别重做；规则变更时先做差异比对，只重做指纹真正变化的条目。
  3. 对连续超时的 bvid（如 20–29 次尝试的样本）设「单 bvid 终身最大尝试次数」死信闸门，除非用户显式解除。
- **预期收益**：插件侧 1213 次调用中重复部分（约 1092 次中的大部分、26.82M token / 41.69 h 的显著份额）可被直接剪除；按「每个重复 bvid 至少少一次 240 s 超时」保守估算，可省 **10–20 小时墙钟与 10–20M token**。
- **风险**：缓存过严会在视频字幕/评论更新后复用旧结论——用快照指纹而非仅 bvid 作键即可化解；模板版本变更需要重新成文时，必须由模板版本号触发失效，不能静默复用。

### P4｜成文链路内部：确定性校验前移，压缩重试与 prompt

- **触发场景**：synthesis 475 次失败 / 37.86 h；`EDITORIAL_OUTPUT_INVALID`（如 ingredient category 枚举、prep 非空）与引文校验失败曾触发整篇重写。
- **改造方向**：
  1. 在模型请求前用确定性代码预填可从字幕/快照直接得到的结构化字段（时长、分区、标题、bvid、字幕行秒数映射、收藏夹归属），并按字节预算对长材料做 map-reduce 分块（借鉴 BiliNote `request_chunker.py:11-161`、`universal_gpt.py:233-339`），减少单次请求体积与 240 s 超时概率；提示词中移除与代码校验重复的枚举说明，改为精简约束。
  2. 把格式/枚举/字数/证据 ID 类校验前移为静态门禁（借鉴 `summaryContract.ts:41-127`、`score_bili_note.py:54-100`），失败时优先做**局部字段容错修复/定点重问**（仅坏字段），而不是整篇重写；引文规范化与回映保持现有确定性实现。
  3. 依据实际成功率与耗时数据重新评估各路由：当前 `doubao/acp-deepseek-v4-1-flash` 44.1%、`deveco/DeepSeek-V4.1-Flash-1214` 49.4%，远低于 `qwenwork/flash` 64.3%；在不改变成文质量的前提下优先稳定路由，可显著减少超时等待。
  4. **把用户硬性约束变成落盘前静态门禁**：针对 R7 的 42 篇返工，增加「`web` 档笔记的注意事项必须含可回查的外部来源链接与核对结论」「`recipe` 模板必需字段齐备」等确定性校验，不合规拒绝落盘并给出明确错误码，避免语义误读扩散成整批重做。
- **预期收益**：减少 `validationRetries` 触发的整篇重写与 240 s 超时浪费；插件侧等待时间有望从 41.69 h 降到 15–25 h 量级，token 降低 30–50%；静态门禁可将「整批返工」拦截在第一条（单次事故量级 1.33 亿 token）。
- **风险**：局部修复可能破坏跨字段一致性（如原料清单与步骤对应），需限定只用于单字段枚举/格式类错误；路由调整属用户模型策略，仅提供建议不私自修改。

### 源码精确改动清单（0.14.6 之后仍未解决的 9 项）

| # | 具体模块与 `文件:行号` | 触发场景 | 当前实测消耗 | 确定性改造方向 | 预期收益 | 风险 |
|---|---|---|---|---|---|---|
| 1 | `editorial-store.js:21,144,157`；`orchestrator.js:2661-2664,2965-2980,3147` | 同 bvid 跨 run 重跑、改阈值/提示词/模型、失败重试 | 跨 run 同 `(bvid,stage)` 重复成功调用 312 次≈**12.71M token**（账本 ~30.2M 的 42%）；`assessments.json` 300/300 满且持续淘汰；`included` 不短路，重复检查在合成后 | 按 `bvid+part+指纹` 建正向缓存/幂等键；`included` 命中且 noteId 有效直接返回；重复检查前移到 `2661`；容量提升+LRU；`materialHash` 剔除波动字段 | 省 **~12.7M token（42%）** 与 300+ 次模型往返，24.6 h 超时中相当部分可消除 | 用户显式刷新/改模板需 `forceRefresh` 绕过；不得把模型故障写负缓存 |
| 2 | `orchestrator.js:2115,2336-2388`（2340/2381 整篇重发）；`editorial-selfheal.js:196-254`；`orchestrator.js:873-930,1217-1494`（1328 早退） | JSON 解析或 claims/evidence/templateData 校验失败 | synthesis 成功调用中 attempt≥2 共 162 次=**9.51M token**（占 synthesis 成功 63.7%）、7.1 h；75 个草稿中 34 个 `EDITORIAL_OUTPUT_INVALID`，135 条错误里 **112 条为字幕引文** `QUOTE_NOT_FOUND/AMBIGUOUS`；`repairDraftEvidence` 只修 danmaku/comment 未覆盖 transcript，遇一条错整批失败 | 把模糊对齐/就近消歧/坏证据丢弃扩展到 transcript（设相似度下限）；确定性修复 claim 纯度/长度与 templateData 字段裁剪；重试只发局部 diff 而非重发全证据+模板指南；模板 schema 错直接回退 `selectTemplateForNote` | 省 9.51M 的 **60–80%（5.7–7.6M token）** 与 100+ 次重试耗时 | 模糊对齐须保守、带 warning，绝不虚构引文 |
| 3 | `editorial-prompts.js:134-152,286-313`；`orchestrator.js:2538-2600,2806-2821,2856-2857`；`template-prompts.js:25-228`；`sources.js:132-156` | 每次 assessment / synthesis 组包 | 7 份模板指南共 14.3k 字符且 `NOTE_BASICS/NOTE_DEPTH_RULES` 重复 7 遍≈13.9k；community/web 档塞 1000 条弹幕+50 条热评及回复+全量字幕，assessment 也付全量；`dedupeNoise` 未在 editorial 路径使用；synthesis 中位 **51,390 token/次**（max 150,754），输出中位 13,399 | 用已有 `detectTemplateId`（`orchestrator.js:2786`）确定性锁定单模板，仅注入 1 套指南；公共规则提到系统层一次；复用 `dedupeNoise` + 相关性/点赞 top-N 筛选社区证据；assessment 只给字幕+标题+简介+精选样本；超长字幕窗口化 | 每次省 **7–15k token，合计 4–7M**，并降低 240 s 超时率 | auto 模板多样性略降；保留高赞/事实纠错评论以免漏争议 |
| 4 | `orchestrator.js:4522-4588`（4573 snapshots）；`snapshots.js:1350-1432`；`tools.js:1830-1897`（1838 depsProbe）；`deps.js:216-263`；`watch.js:1766-1800`；`http.js:1182-1200` | 94 次 `status` 调用 | 每次读 445 个 manifest.json 并全量回显（94×445≈**41,830 次文件读**，4.10 MB）；每次 spawn `where yt-dlp/ffmpeg`；`http.js` 已有 10s depsCache 但工具侧未复用 | status 只回 totals+最近 N 条，明细另开分页 action；`summarizeSnapshots` 加 mtime/TTL 缓存；复用 depsCache；`watch.getStatus` 仅回 selection 摘要+计数 | 单次 43.6 KB→**~2 KB**，省 3.9 MB 与数百次子进程/文件读 | 保留 `watch.selection` 契约（回答勾选硬规则依赖） |
| 5 | `tools.js:2267-2285`；`model-profiles.js:629-682,369-426`；`tools.js:2331` | 96 次 `settings.get` | 6.14 MB（64–87 KB/次）：整份 config + 无缓存全量模型目录（每 provider `listModels`、每 model `resolveModelInfo`）+ 全部提示词模板；0.14.6 只精简了 `update` | 默认只回生效配置与阶段可用性；catalog/templates 拆为按需只读并加 TTL 缓存；`update` 回报的 `editorialCapabilities` 改按需 | 96 次省 **4–5 MB** 与数百次宿主目录调用 | Agent 校验推理等级时需指向新 action |
| 6 | `http.js:976-1180`（1150/1159/1160/1162/1163） | 21 次 `library:bootstrap` | 1.13 MB（54 KB/次）：面板聚合体直接给 Agent，全量重读笔记/收藏夹/任务日志/订阅/审计 + 445 个 manifest | Agent 侧提供最小 bootstrap（workspace/gates/watch.selection/计数），面板保留完整版，或加 `fields` 白名单 | 省 ~1 MB 回显与 21×445 次 manifest 读 | 面板行为不变，两条路径分离 |
| 7 | `tools.js:1556-1613`（1568-1574 getNote）；`watch.js:2548-2572,1012-1073,2415` | 大批量 `poll` 返回与状态落盘 | `enrichWatchResult` 对每条 noted 读整篇 note JSON 只为 `templateId`；skips/planned/assessed/failed 全量线性膨胀无 cursor；每完成一条写一次 `watch-state` | 从 kb 摘要取 `templateId`；skips 按 reason 聚合计数+截断；状态文件按批落盘；返回 cursor 分页 | 显著降低大批量 poll 返回体与磁盘 IO，避免 8 分钟预算后宿主重读 | 排障逐条清单改由独立只读 action 提供 |
| 8 | `tools.js:910-938,1070,1169`；`contracts.js:799` | `templates` 列表统计使用量 | listNotes 后对每条笔记 `getNote` 读整篇 JSON 只为 `templateId` | `toNoteSummary` 补 `templateId` 索引，直接由 `kb.json` 统计或加计数缓存 | 消除 O(N) 全笔记文件读 | 摘要结构与契约测试需同步更新 |
| 9 | `tools.js:119-145`（WORKSPACE_GUIDANCE ~3.6k 字符）、`:2418-2865`（15 工具定义 ~25.8k 字符） | 每一步请求都携带静态上下文 | settings/account/library 策略在 guidance 与 description 中重复两遍；静态描述构成 387M cacheRead 的固定基数 | guidance 收敛为指针，每种策略保留单一权威副本，长文本移入 catalog 按需读取 | 若静态上下文减 10–15k token/步，2329 步约省 **23–35M cacheRead token（6–9%）** | 必须保留「禁用 CUA/截图/改策略文件」硬规则的单一权威副本 |

## 四、分阶段路线图与验收指标

| 阶段 | 动作 | 前置条件 | 验收指标（对照本基线） |
|---|---|---|---|
| S0（当天，零代码） | 重启 DSH 激活 0.14.6；用户在设置页把并发 1→3，评估关闭备用自动切换 | 不在活跃长任务中重启 | `settings:get` 与 `list_notes` 平均返回体下降；`settings:update` 回执降至百字节级；同批吞吐约 ×2 |
| S1（契约瘦身） | P1：list_notes 筛选与投影、get_note 分段、settings.get 分区、status 心跳化、list_assessments 过滤 | 契约测试覆盖显式 `includeBody/includeSettings` | 工具返回总量 ~70 MB → **<25 MB**；步均 token 169,364 → **<110,000** |
| S2（去重与批量） | P3 成文幂等缓存 + P2 后台作业队列与确定性计划 | 快照指纹与模板版本可用于缓存键 | 成功后再 run 的 bvid 116 → **0**；`run`/`poll` 同步阻塞 76.08 h → **<15 h**；步数 2329 → **<900** |
| S3（链路提速） | P4 结构化字段预填、局部容错修复、路由稳定性评估 | 不改变证据严格度与模板校验 | synthesis 失败 475/734 → **<20%**；插件侧总等待 41.69 h → **<20 h**；宿主总 token 394M → **<100 M** |

## 五、风险评估与「输出效果不变」护栏

| 风险 | 触发场景 | 缓解措施 |
|---|---|---|
| Agent 因字段投影丢失而二次拉取（N+1） | list_notes / get_note / settings.get 默认瘦身后 | 默认投影覆盖高频判定字段（标题、bvid、模板、时间、归属、导语、失败码）；工具描述写明按需参数；用 smoke 测试验证常见判定不触发二次调用 |
| 缓存复用旧结论 | 视频字幕/评论更新、模板版本升级、tier 或联网核对要求变化 | 成文缓存键包含「bvid + 快照指纹 + 模板版本 + tier + 策略版本」，任一变化即失效；`forceRetry` 显式绕过 |
| 后台作业崩溃/重复写 | 长批运行中宿主退出或插件重载 | 复用现有短提交锁与 `write-idempotency`；作业状态落盘可恢复；单进程内运行，不引入多进程并发写同一数据根 |
| 并发提高触发模型限流 | `concurrency` 1→3/4 | 先 3，保留熔断与 `maxModelCallsPerBatch` 硬预算；异常时自动降回 1 |
| 关闭备用降低出稿覆盖率 | 主模型超时直接死信 | 属用户模型策略字段，只给建议不擅自修改；由用户在设置页权衡「快」与「尽量出稿」 |
| 局部容错修复影响跨字段一致性 | 原料清单与步骤对应 | 仅限枚举值/非空/格式类单字段错误，涉及语义一致性的错误仍整篇重写 |
| 0.14.6 尚未长跑验收 | README 明确「尚未在真实 500+ 篇任务上做小时级长跑验收」 | S0 后选一个小收藏夹（20–30 条）做对照跑，记录 token/步、耗时、笔记质量差异再扩大 |

## 六、同类项目对标：哪些劳动本不该交给大模型

先澄清一个前提：`luxiaosen1995/bili-note` 在 GitHub 返回 404；本机 `dsh-zhiku-private-archive-20261223/repo-original/bili-notes` 与 `dsh-bili-notes-baseline-20261221-022551/bili-notes` 经 `diff -rq` 验证完全一致，且是**数据目录**而非代码仓库。真正有参考价值的同类实现如下（均为一手来源）：

| 参考项目 | 来源 | 确定性替代的关键做法 | 对知库的适配判定 |
|---|---|---|---|
| **JefferyHcool/BiliNote**（8,009★，Python FastAPI + Tauri） | https://github.com/JefferyHcool/BiliNote ；`backend/app/services/note.py:132-189,399-426,497-529,571-622`、`backend/app/gpt/universal_gpt.py:98-153,233-339`、`backend/app/gpt/request_chunker.py:11-161`、`backend/app/routers/note.py:189-303`、`backend/app/utils/note_helper.py:34-65` | 缓存→平台字幕→转写三级瀑布；SHA256 `source_signature` + `.gpt.checkpoint.json` 分块/阶段断点续跑；按 UTF-8 字节预算贪心装块；正则替换时间戳为原片深链；FastAPI `BackgroundTasks` 提交即返回 task_id + 轻量状态轮询；**仅总结阶段用 LLM** | **直接迁移**：synthesis 分块 + checkpoint（直击 380 次超时、185 s/次大请求）、字节预算分块、正则后处理 |
| **Rimagination/bili-note**（374★，Python Skill） | https://github.com/Rimagination/bili-note ；`scripts/run_bili_note.py:1-7,656,790`、`scripts/score_bili_note.py:16-23,54-100` | 脚本明写「orchestrates the stable, non-LLM parts：metadata、subtitles、comments、archive、evidence indexes」；已有产物直接 skip；纯正则算字数、按证据 ID 模式计数并校验关键帧，用确定性 QA 替代 LLM 自检 | **直接迁移**：结构化/证据密度的本地门禁与产物 skip |
| **lucky-Luor/bilibili-douyin-notes**（238★） | https://github.com/lucky-Luor/bilibili-douyin-notes ；`scripts/transcript_chunk.py:3-19,42-60,86-91`、`scripts/apply_glossary.py:3-47`、`SKILL.md:61,64,225,239,247` | 15000 字符分块 + 重叠 + `.tmp→os.replace` 原子写 + **stdout 只出 JSON 摘要（避免大文本进入 agent 上下文）**；正则词表纠错替代 LLM；`existing_note:true` 原位修正不整篇重写；笔记 SHA + 模板未变则复用缓存 | **直接迁移**：工具输出只回摘要、`existing_note` 幂等、正则术语后处理 |
| **caiqianzhang/bilinote**（CLI + MCP） | https://github.com/caiqianzhang/bilinote ；`src/bilinote/batch.py:26-70,245-303,302-448` | 分 P 列表 24h TTL 磁盘缓存；输出已存在即 skip；有界任务窗口 `jobs*4`、并发 `jobs`、连续失败 `fail_fast` 熔断、结构化 `on_event` 精简进度 | **需适配**：有界并发 + 精简结构化进度可直接借鉴，不引入外部队列服务 |
| **Vadymk95/youtube-transcript-notes** | https://github.com/Vadymk95/youtube-transcript-notes ；`src/summary/summaryContract.ts:41-127`、`README.md:26-44` | `validateSummary` 静态校验必需标题/列表/占位符残留/推测词位置；manifest 记录字符预算指标 | **直接迁移**：把格式类校验从「模型重写」改为静态校验器 |
| 通用方案：GPTCache / BullMQ | https://github.com/zilliztech/GPTCache 、https://bullmq.io/ | exact-hash 缓存、attempts/backoff、job 去重、限流、死信队列 | **只借鉴模式，不引入服务**：本地单进程插件形态不适合新增 Redis/GPTCache 服务；语义相似缓存**不可用**（笔记必须逐条证据可溯源） |

**现有插件的确定性基础并不差，问题在于缓存层级和粒度**：`plugin/src/orchestrator.js:1763-1835` 已有 `routeResolveCache`（20 s）、`materialCache`（15 min 内存）、`inFlightEditorial` 与熔断器，`:2650-2695` 在 assessment 前按 fingerprint 查 `findAssessment`；`plugin/src/model-policy.js:20-34,55-90` 已把模型策略锁成用户专属。缺口是：
1. **缓存是负向且容量封顶 300**：`editorial-store.js:21` `MAX_RECORDS=300`、`:144 findAssessment`、`:157 recordAssessment`——`assessments.json` 实测 300/300 满、300 个不同指纹并持续淘汰；`findAssessment` 仅对 `not_worthy/insufficient` 短路，`included` 不短路，重复笔记检查要到 `orchestrator.js:2965`（合成之后）才做。这正是 116 个 bvid 成功之后仍被重复 run 的**机制性根因**。
2. `plugin/src/tools.js:139` 的自述已点明「每一步都会让宿主重读整段上下文」，而 `:153-164` 的 `renderJson` 直接 `JSON.stringify(value, null, 2)` 全量输出、无字段白名单与字符上限；`:2623` 默认 8 分钟 poll 预算，直接对应实测 581.5 s 平均阻塞；
3. 数据根 8.1 GB 中 8.0 GB 是 `snapshots` 视频备份（2929 文件），与 token/模型调用无关，不应列为优化目标；
4. 需要澄清的是：`templates.js`、`collections.js`、`note-lifecycle.js`、`reconcile.js`、`collection-autosync.js` **本就是确定性实现**，模板选择、收藏夹归类、重复判定并未交给 LLM——真正该补的是正向缓存、prompt 证据预算、工具返回契约与消除 N+1，而不是把这些判定「改成代码」。

**最有价值的一条跨项目共识**：确定性代码负责「抓材料、算指纹、分块、去重、校验、落盘、调度、回摘要」，大模型只负责「从已验证材料中写出不可替代的语义内容」。知库当前把过多判定和编排交给了宿主 Agent 的每一步循环，才产生 3.94 亿 token 的缓存重读。

## 七、复现口径

- **会话解压**：`"C:\Program Files\7-Zip\7z.exe" x -so "C:\Users\78221\.dsh\sessions\<zhiku 目录>\session-<id>\session.v4.jsonl.zstd"`，按行 `json.loads`。
- **宿主 token**：累加全部 `type=="assistant/message"` 的 `data.usage.totalTokens` / `cacheReadTokens`；`a806ca40` 得 52,735,250，与 CHANGELOG 0.14.6 一致，口径已校验。
- **工具返回体**：累加 `type=="tool/ptc-dispatch"` 的 `data.content[].text` UTF-8 字节数，按 `name` + `arguments.action` 分组。
- **阻塞时长**：配对 `tool/ptc-dispatch-start.subCallId` 与 `tool/ptc-dispatch.subCallId` 的 `time` 差值。
- **缓存重读拟合**：对每个会话按 `step/end` 逐步累加此前已产生的 `tool/result` 字节，得 `cumByteSteps = Σ(累计字节 × 每步)`，对 `cacheReadTokens` 作无截距最小二乘：`0.410 token/(byte·step)`，R²≈0.93。
- **插件模型调用**：`local/model-calls.ndjson` 前 1213 条（审计快照；该文件仍在追加，复核时已 1216 条，比例结论不变）。

## 八、会话循环取证细节（补充证据）

- **`poll` 循环**：126 次配对中 41 次 `dryRun`（中位 0 s）、85 次真实执行（中位 721.9 s ≈12 min，均值 861.2 s，最大 3500.3 s ≈58 min）；18 次 `Error: tool call aborted`；66 次成功返回中 **62 次 `stoppedBy:"TIME_BUDGET"`**。典型参数 `limit:99, maxDurationMs:480000/1500000`，单次 ptc-dispatch 最大 49,933 字符。轮询结果体携带完整 note/assessment/failed 数组。
- **显式等待循环**：18 次 `await new Promise((res) => setTimeout(res, 60000)); inspect("waited 60s");`；`wait_agent({timeout_ms:300000})` 60 次。主会话 `1e781c13`（349 步、87,124,913 token）大量 `list_agents`/`wait_agent` 轮询。
- **三段同构重复只读查询**（真实摘录）：
  - `0d108e6a` seq=24：`const [status, settings, folders, rule] = await Promise.all([tools["bili_notes.status"]({}), tools["bili_notes.settings"]({action:"get"}), tools["bili_notes.folders"]({}), tools["bili_notes.rule"]({action:"get"})]);`
  - `9aeca265` seq=23 同构五连查；seq=387 又 `status → settings get → library` 轮询 watch 状态。
  - `635ce944` seq=312 / `b51c232f` seq=136：`const ln = await tools["bili_notes.library"]({action:"list_notes"}); const notes = ln.notes || []; const hit = notes.filter(n => n.source?.bvid === bvid);` ——每条 `run` 前后全表重读。
- **时间线报告失败谱**：89 次失败中 58 次 `Timeline summary timed out`（65.2%）、14 次空回复耗尽 4096 tokens、5 次 `EMPTY_RESPONSE`、5 次 `Timeline summaries cannot call tools`；策略恒为 `[900000,4,4]`；失败高度集中于 `1e781c13`（115 次请求 / 67 次失败），且存在超时后立即重试（如 `9aeca265` seq=313→314 fail→315 重试）。
- **0.14.6 安装前后对照**：`9aeca265` 步均 132,864 token，明显低于旧主线 `1e781c13` 249,642、`a806ca40` 240,800、`0dddd947` 238,146；其 `timeline/failure` 率由 `1e781c13` 的 58.3% 降到 17.2%；但其 `tool/ptc-dispatch` 均值 15,017 与旧会话 `0dddd947` 14,710 同量级、单步 response 中位 1,180 字符与旧会话 1,160–2,056 无显著差异——与 R6 的「宿主未重启，精简回执尚未生效」完全一致。
